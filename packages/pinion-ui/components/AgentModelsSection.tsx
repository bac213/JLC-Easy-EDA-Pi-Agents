"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  CircuitBoard,
  Compass,
  Cpu,
  FileCode2,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Zap,
} from "lucide-react";
import {
  ADVISOR_CAPABLE_ROLES,
  DEFAULT_AGENT_HARNESS_CONFIG,
  DEFAULT_COT_INJECTION_BY_ROLE,
  DEFAULT_ROLE_ADVISOR_CONFIG,
  type AdvisorMode,
  type AdvisorReviewSchedule,
  type AgentHarnessConfig,
  type AgentRole,
  type CotInjectionMode,
  type CotPrefillProbeEntry,
  type DesignDomain,
  type PiModel,
  type RoleAdvisorPref,
} from "@/lib/control/types";
import { cn } from "@/lib/utils";
import { THINKING_LEVELS, thinkingLabel } from "@/lib/thinking";
import { ConfigPresetsBar, type ConfigPresetItem } from "./ConfigPresetsBar";
import { ModelPicker } from "./ModelPicker";
import { SelectDropdown } from "./SelectDropdown";

interface RoleModelPref {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
  cotInjection?: CotInjectionMode;
  advisor?: RoleAdvisorPref;
}

const ADVISOR_CAPABLE_ROLE_SET = new Set<AgentRole>(ADVISOR_CAPABLE_ROLES);
const EARLY_COMPACT_RATIO_PRESETS = [0.5, 0.6, 0.7, 0.8] as const;

type RoleModelsMap = Partial<Record<AgentRole, RoleModelPref>>;

interface AvailableModelOption {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  input?: string[];
  supportsVision?: boolean;
  supportsPdf?: boolean;
  thinkingLevels?: string[];
  contextWindow?: number;
}

const ROLE_META: ReadonlyArray<{
  id: AgentRole;
  domain: DesignDomain;
  zh: string;
  en: string;
  badgeCls: string;
  descZh: string;
  descEn: string;
  fallbackHintZh: string;
  fallbackHintEn: string;
}> = [
  {
    id: "orchestrator",
    domain: "sch",
    zh: "SCH 原理图编排主脑",
    en: "SCH Orchestrator",
    badgeCls: "bg-accent/15 text-accent border-accent/30",
    descZh: "SCH 原理图阶段总编排：需求拆解、架构规划、plan.yaml 维护、选型/脚本/终审调度，完成后经 handoff_to_pcb 交棒给 PCB 编排",
    descEn: "SCH-domain orchestrator: requirements, plan.yaml, selection/script/audit dispatch, and clean handoff_to_pcb to PCB Orchestrator",
    fallbackHintZh: "留空则使用 Pi 全局默认模型",
    fallbackHintEn: "Blank uses Pi global default",
  },
  {
    id: "selection",
    domain: "sch",
    zh: "选型子会话",
    en: "Selection",
    badgeCls: "bg-warning/15 text-warning border-warning/30",
    descZh: "联网调研、立创搜料、精读 PDF 手册（含看图核验引脚）并交付 circuit.yaml",
    descEn: "Web research, LCSC parts lookup, PDF datasheet review & circuit.yaml",
    fallbackHintZh: "留空则自动继承父会话模型（无父会话时用 Pi 默认）",
    fallbackHintEn: "Blank inherits parent session model",
  },
  {
    id: "library",
    domain: "sch",
    zh: "建库专员 (S2.5)",
    en: "Library Builder (S2.5)",
    badgeCls: "bg-info/15 text-info border-info/30",
    descZh: "按需介入缺库元件（新品 IC / 冷门连接器 / 淘宝模块）：读 PDF 尺寸图或模块富摘要，经 Tier 1 复用 / Tier 2 原生 17 类向导 / Tier 3 自定义焊盘建入工程库、跑 4 道硬校验并看渲染图自检回填 UUID（推荐视觉 + 几何能力强的模型）",
    descEn: "On-demand custom library builder for missing ICs, connectors & modules: Datasheet/search-driven Tier 1–3 footprint & functional symbol creation into Project Library with 4 deterministic checks & render self-check (vision model recommended)",
    fallbackHintZh: "留空则自动继承父会话模型（建议指定支持视觉读图的模型）",
    fallbackHintEn: "Blank inherits parent session model (vision-capable model recommended)",
  },
  {
    id: "script",
    domain: "sch",
    zh: "脚本子会话",
    en: "Script",
    badgeCls: "bg-success/15 text-success border-success/30",
    descZh: "严格按 circuit.yaml 调 EDA 写接口摆原理图器件、连线并回读 DRC（仅负责原理图，不再被 PCB 借用）",
    descEn: "Places schematic parts, wires nets & runs DRC strictly from circuit.yaml (SCH only — PCB uses dedicated roles below)",
    fallbackHintZh: "模型留空则继承父会话；可单独把思考等级设为「低 (low)」",
    fallbackHintEn: "Blank model inherits parent; you can set Thinking to Low independently",
  },
  {
    id: "audit",
    domain: "sch",
    zh: "SCH 终审与 PCB 交接 (S4)",
    en: "SCH Signoff & PCB Handoff (S4)",
    badgeCls: "bg-info/15 text-info border-info/30",
    descZh: "S4 二合一角色：原理图终审与保拓扑整修（audit-report.md）+ 同步产出 PCB 交接档案（pcb-brief.yaml，含 100% 器件互斥归属、DNP 表与 Layout 规范），兼容 Agent 自画图与人工手绘图",
    descEn: "Unified S4 role: SCH audit & polish (audit-report.md) + PCB handoff brief (pcb-brief.yaml with exclusive ownership, DNP & guidelines)",
    fallbackHintZh: "留空则自动继承父会话模型（原 PCB 交接建档已合并至此角色）",
    fallbackHintEn: "Blank inherits parent session model (replaces legacy standalone PCB Handoff)",
  },
  {
    id: "general",
    domain: "sch",
    zh: "通用会话",
    en: "General",
    badgeCls: "bg-raised text-fg-muted border-line-strong",
    descZh: "无角色限制的自由问答与辅助调试会话",
    descEn: "Unrestricted freeform chat & debugging session",
    fallbackHintZh: "留空则使用 Pi 全局默认模型",
    fallbackHintEn: "Blank uses Pi global default",
  },
  {
    id: "pcb_floorplan",
    domain: "pcb",
    zh: "PCB 编排主脑（板框 / 宏观拼板 / 实板电气布线铺铜微调）",
    en: "PCB Orchestrator (Outline / Macro Pack / Electrical Routing & Micro-Ops)",
    badgeCls: "bg-accent/15 text-accent border-accent/30",
    descZh: "同档顶层 PCB 总编排主脑：与用户协商板框（绘框或承接异形框）、并发派发局部成块、完成宏观异形拼板，并在落盘后专注执行实板电气布线、铺铜与微调施工，调度纯终审签收；电气签收通过后按需派发 P5 丝印美工专员 (pcb_silkscreen)",
    descEn: "Peer top-level PCB orchestrator: board-outline negotiation, parallel local block dispatch, macro block packing, electrical-first live board routing/pour/micro-ops, pure signoff review dispatch, and on-demand post-signoff P5 silkscreen handoff (pcb_silkscreen)",
    fallbackHintZh: "独立 PCB 角色配置，推荐强推理模型以统筹全局拓扑与实板施工",
    fallbackHintEn: "Dedicated PCB role; reasoning model recommended for board topology & live routing",
  },
  {
    id: "pcb_layout",
    domain: "pcb",
    zh: "PCB 局部布局",
    en: "PCB Layout",
    badgeCls: "bg-success/15 text-success border-success/30",
    descZh: "Block-First 纯局部沙箱成块专员：在隔离沙箱中按模块完成局部异形成块（ModuleBlock）、关键信号优先排布与微判断体检，零写实板；亦驱动工作台「Agent 试排」（推荐支持视觉的模型）",
    descEn: "Block-First pure local sandbox builder: builds per-module irregular ModuleBlocks with critical-signal priority and Micro-Judge checks (zero live board writes); also powers Workbench Agent Trial (vision recommended)",
    fallbackHintZh: "工作台「Agent 试排」严格使用此模型，绝不回退原理图脚本角色",
    fallbackHintEn: "Workbench Agent Trial strictly uses this model (zero fallback to SCH script)",
  },
  {
    id: "pcb_review",
    domain: "pcb",
    zh: "PCB 终审签收（落盘 / DRC / DFM / 后仿真）",
    en: "PCB Signoff Review (Land / DRC / DFM / Post-Sim)",
    badgeCls: "bg-warning/15 text-warning border-warning/30",
    descZh: "PCB 纯终审与唯一落盘闸门：跨 SCH/PCB 审单并原子落盘实板，执行官方 DRC、DFM 制造性检查、后仿真（SI/PI）与制板文件导出签收；严禁直接微操改板，所有整改项退回 PCB 编排修复（推荐支持视觉的强推理模型）",
    descEn: "Pure PCB signoff & sole landing gate: cross-SCH/PCB review, atomic board landing, official DRC, DFM manufacturability check, post-layout SI/PI simulation & export; strictly zero micro-ops (routes fixes back to PCB Orchestrator; vision + reasoning recommended)",
    fallbackHintZh: "独立 PCB 角色配置，留空时仅使用 PCB 域默认/Pi 全局默认",
    fallbackHintEn: "Dedicated PCB role; never falls back to SCH script",
  },
  {
    id: "pcb_silkscreen",
    domain: "pcb",
    zh: "PCB 丝印与板面美工 (P5 · 铜皮只读)",
    en: "PCB Silkscreen & Artwork (P5 · Copper-Immutable)",
    badgeCls: "bg-info/15 text-info border-info/30",
    descZh: "P5 按需丝印与板面美工专员（电气终审签收后启动）：负责位号防压焊盘排布、极性/接口标注、丝印外框与 SVG 图案/Logo 创作，严格遵守铜皮绝对只读硬锁并经丝印专属 DFM 与视觉渲染闭环验收（强烈推荐强视觉与审美能力的多模态模型）",
    descEn: "On-demand P5 silkscreen & board artwork specialist (launched after electrical signoff): refdes de-overlapping, polarity/pinout labels, outlines & SVG artwork/logos under a strict copper-immutability lock with silkscreen-only DFM and visual render verification (strong multimodal vision/aesthetic model strongly recommended)",
    fallbackHintZh: "强烈建议单独指定强视觉与审美能力的多模态模型；留空时仅使用父会话/Pi 全局默认",
    fallbackHintEn: "Strongly recommended to select a strong vision/aesthetic multimodal model; blank uses parent/Pi default",
  },
];

const THINKING_OPTIONS: ReadonlyArray<{ value: string; zh: string; en: string }> = [
  { value: "", zh: "默认思考等级", en: "Default thinking" },
  // One ladder for both places: the picker bar and this dropdown.
  ...THINKING_LEVELS.map((value) => ({
    value,
    zh: thinkingLabel(value, true),
    en: thinkingLabel(value, false),
  })),
];

interface AgentRolePresetItem {
  id: string;
  name: string;
  roleModels: RoleModelsMap;
  updatedAt: number;
}

interface AgentModelsPayload {
  roleModels?: RoleModelsMap;
  availableModels?: AvailableModelOption[];
  presets?: AgentRolePresetItem[];
  activePresetId?: string | null;
  cotCircuitBreakerEnabled?: boolean;
  defaultCotByRole?: Partial<Record<AgentRole, CotInjectionMode>>;
  prefillCache?: CotPrefillProbeEntry[];
  advisorGlobalEnabled?: boolean;
  harnessConfig?: AgentHarnessConfig;
}

function buildAdvisorModeOptions(isZh: boolean) {
  return [
    { value: "hybrid", label: isZh ? "混合模式（主动 + 巡检，推荐）" : "Hybrid (Tool + Proactive)" },
    { value: "tool", label: isZh ? "仅主动求助（eda_advisor）" : "Tool Only (eda_advisor)" },
    { value: "proactive", label: isZh ? "仅自动巡检（后台介入）" : "Proactive Review Only" },
    { value: "off", label: isZh ? "关闭" : "Off" },
  ];
}

function buildAdvisorScheduleOptions(isZh: boolean) {
  return [
    { value: "steps", label: isZh ? "按步数 (steps)" : "By Steps" },
    { value: "time", label: isZh ? "按时间 (time)" : "By Time" },
  ];
}

function advisorModeShortLabel(mode: AdvisorMode, isZh: boolean): string {
  switch (mode) {
    case "hybrid":
      return isZh ? "混合" : "Hybrid";
    case "tool":
      return isZh ? "主动求助" : "Tool";
    case "proactive":
      return isZh ? "自动巡检" : "Proactive";
    case "off":
    default:
      return isZh ? "关闭" : "Off";
  }
}

function formatAdvisorSummary(
  advisor: RoleAdvisorPref | undefined,
  globalEnabled: boolean,
  isZh: boolean,
): { label: string; active: boolean } {
  if (!advisor || (!advisor.enabled && !advisor.modelId)) {
    return { label: isZh ? "未配置" : "Not configured", active: false };
  }
  const modelText = advisor.modelId
    ? advisor.provider
      ? `${advisor.provider}/${advisor.modelId}`
      : advisor.modelId
    : isZh
      ? "未选模型"
      : "No model";
  if (!advisor.enabled || advisor.mode === "off") {
    return {
      label: isZh ? `已暂停 · ${modelText}` : `Paused · ${modelText}`,
      active: false,
    };
  }
  const scheduleText =
    advisor.mode === "tool"
      ? ""
      : advisor.reviewSchedule === "time"
        ? isZh
          ? ` · 每 ${Math.round(advisor.reviewIntervalMs / 1000)}s`
          : ` · every ${Math.round(advisor.reviewIntervalMs / 1000)}s`
        : isZh
          ? ` · 每 ${advisor.reviewEverySteps} 步`
          : ` · every ${advisor.reviewEverySteps} steps`;
  const globalNote = !globalEnabled ? (isZh ? " (全局未开)" : " (Global Off)") : "";
  return {
    label: `${advisorModeShortLabel(advisor.mode, isZh)} · ${modelText}${scheduleText}${globalNote}`,
    active: globalEnabled && Boolean(advisor.modelId),
  };
}

function cotDefaultShortLabel(mode: CotInjectionMode, isZh: boolean): string {
  switch (mode) {
    case "gated":
      return isZh ? "按需注入" : "Gated";
    case "always":
      return isZh ? "每轮常驻" : "Always On";
    case "prefill":
      return isZh ? "强效 + 预填充" : "Always + Prefill";
    case "off":
    default:
      return isZh ? "关闭" : "Off";
  }
}

function buildCotOptions(defaultMode: CotInjectionMode, isZh: boolean) {
  const defaultShort = cotDefaultShortLabel(defaultMode, isZh);
  return [
    {
      value: "",
      label: isZh ? `默认（${defaultShort}）` : `Default (${defaultShort})`,
    },
    { value: "off", label: isZh ? "关闭" : "Off" },
    { value: "gated", label: isZh ? "按需注入（推荐）" : "Gated (Recommended)" },
    { value: "always", label: isZh ? "每轮常驻（强效）" : "Always On (Strong)" },
    { value: "prefill", label: isZh ? "强效 + 预填充" : "Always + Prefill" },
  ];
}

function findPrefillProbeEntry(
  entries: CotPrefillProbeEntry[],
  provider: string,
  modelId: string,
  thinkingLevel: string,
  modelReasoning?: boolean,
): CotPrefillProbeEntry | null {
  if (!modelId) return null;
  const now = Date.now();
  const matches = entries.filter(
    (entry) =>
      entry.modelId === modelId &&
      (!provider || entry.provider === provider) &&
      !(entry.expiresAt > 0 && entry.expiresAt < now),
  );
  if (matches.length === 0) return null;
  const preferThinking =
    thinkingLevel === "off"
      ? false
      : thinkingLevel
        ? true
        : modelReasoning === false
          ? false
          : null;
  const sorted = [...matches].sort((a, b) => {
    if (preferThinking !== null) {
      const aMatch = a.thinkingEnabled === preferThinking ? 1 : 0;
      const bMatch = b.thinkingEnabled === preferThinking ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    return b.probedAt - a.probedAt;
  });
  return sorted[0] ?? null;
}

function summarizeRoleModels(map: RoleModelsMap): string {
  const parts: string[] = [];
  for (const r of ROLE_META) {
    const p = map[r.id];
    if (p?.modelId) parts.push(`${r.id}:${p.modelId}`);
  }
  return parts.join(" · ");
}

async function fetchAgentModels(): Promise<AgentModelsPayload | null> {
  const res = await fetch("/api/settings/agent-models", { cache: "no-store" });
  if (!res.ok) return null;
  // Every API route answers with the `{ ok, data }` envelope — reading the
  // fields off the top level silently yields an empty model list.
  const json = (await res.json()) as { data?: AgentModelsPayload } & AgentModelsPayload;
  return json.data ?? json;
}

export function AgentModelsSection({
  isZh,
  onFeedback,
}: {
  isZh: boolean;
  onFeedback: (msg: string) => void;
}) {
  const [roleModels, setRoleModels] = useState<RoleModelsMap>({});
  const [availableModels, setAvailableModels] = useState<AvailableModelOption[]>([]);
  const [presets, setPresets] = useState<AgentRolePresetItem[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [cotCircuitBreakerEnabled, setCotCircuitBreakerEnabled] = useState(true);
  const [togglingCircuitBreaker, setTogglingCircuitBreaker] = useState(false);
  const [advisorGlobalEnabled, setAdvisorGlobalEnabled] = useState(false);
  const [togglingAdvisorGlobal, setTogglingAdvisorGlobal] = useState(false);
  const [harnessConfig, setHarnessConfig] = useState<AgentHarnessConfig>(() => ({
    ...DEFAULT_AGENT_HARNESS_CONFIG,
    earlyCompactRoles: [...DEFAULT_AGENT_HARNESS_CONFIG.earlyCompactRoles],
  }));
  const [savingHarness, setSavingHarness] = useState(false);
  const [expandedAdvisors, setExpandedAdvisors] = useState<Partial<Record<AgentRole, boolean>>>({});
  const [defaultCotByRole, setDefaultCotByRole] = useState<
    Partial<Record<AgentRole, CotInjectionMode>>
  >(DEFAULT_COT_INJECTION_BY_ROLE);
  const [prefillCache, setPrefillCache] = useState<CotPrefillProbeEntry[]>([]);
  const [clearingPrefillKey, setClearingPrefillKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const configuredAdvisorCount = useMemo(
    () =>
      ADVISOR_CAPABLE_ROLES.filter(
        (roleId) =>
          Boolean(roleModels[roleId]?.advisor?.enabled) &&
          Boolean(roleModels[roleId]?.advisor?.modelId),
      ).length,
    [roleModels],
  );

  const pickerModels = useMemo<PiModel[]>(
    () =>
      availableModels.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        reasoning: m.reasoning,
        input: m.input,
        supportsVision: m.supportsVision,
        supportsPdf: m.supportsPdf,
        thinkingLevels: m.thinkingLevels,
        contextWindow: m.contextWindow,
      })),
    [availableModels],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      let data = await fetchAgentModels();
      // The model list comes from pi's metadata process and the route caps its
      // wait at 4s, so a cold first open can come back empty. One retry — by
      // then the process is warm — keeps the picker from opening with nothing.
      if (data && (data.availableModels?.length ?? 0) === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        data = (await fetchAgentModels()) ?? data;
      }
      if (data) {
        setRoleModels(data.roleModels ?? {});
        setAvailableModels(data.availableModels ?? []);
        setPresets(data.presets ?? []);
        setActivePresetId(data.activePresetId ?? null);
        if (typeof data.cotCircuitBreakerEnabled === "boolean") {
          setCotCircuitBreakerEnabled(data.cotCircuitBreakerEnabled);
        }
        if (typeof data.advisorGlobalEnabled === "boolean") {
          setAdvisorGlobalEnabled(data.advisorGlobalEnabled);
        }
        if (data.harnessConfig && typeof data.harnessConfig === "object") {
          setHarnessConfig({
            ...DEFAULT_AGENT_HARNESS_CONFIG,
            ...data.harnessConfig,
            earlyCompactRoles: Array.isArray(data.harnessConfig.earlyCompactRoles)
              ? [...data.harnessConfig.earlyCompactRoles]
              : [...DEFAULT_AGENT_HARNESS_CONFIG.earlyCompactRoles],
          });
        }
        if (data.defaultCotByRole) {
          setDefaultCotByRole({ ...DEFAULT_COT_INJECTION_BY_ROLE, ...data.defaultCotByRole });
        }
        if (Array.isArray(data.prefillCache)) {
          setPrefillCache(data.prefillCache);
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const updateRole = (role: AgentRole, patch: Partial<RoleModelPref>) => {
    setRoleModels((prev) => {
      const cur = prev[role] ?? { provider: "", modelId: "" };
      const next: RoleModelPref = {
        provider: "provider" in patch && patch.provider !== undefined ? patch.provider : cur.provider,
        modelId: "modelId" in patch && patch.modelId !== undefined ? patch.modelId : cur.modelId,
        thinkingLevel: "thinkingLevel" in patch ? patch.thinkingLevel : cur.thinkingLevel,
        cotInjection: "cotInjection" in patch ? patch.cotInjection : cur.cotInjection,
        advisor: "advisor" in patch ? patch.advisor : cur.advisor,
      };
      return { ...prev, [role]: next };
    });
  };

  const updateRoleAdvisor = (role: AgentRole, patch: Partial<RoleAdvisorPref>) => {
    setRoleModels((prev) => {
      const cur = prev[role] ?? { provider: "", modelId: "" };
      const baseAdvisor: RoleAdvisorPref = cur.advisor ?? { ...DEFAULT_ROLE_ADVISOR_CONFIG };
      const nextAdvisor: RoleAdvisorPref = {
        ...baseAdvisor,
        ...patch,
      };
      return {
        ...prev,
        [role]: {
          ...cur,
          advisor: nextAdvisor,
        },
      };
    });
  };

  const clearRoleAdvisor = (role: AgentRole) => {
    setRoleModels((prev) => {
      const cur = prev[role];
      if (!cur) return prev;
      const nextRole: RoleModelPref = {
        provider: cur.provider,
        modelId: cur.modelId,
        ...(cur.thinkingLevel ? { thinkingLevel: cur.thinkingLevel } : {}),
        ...(cur.cotInjection ? { cotInjection: cur.cotInjection } : {}),
      };
      const next = { ...prev };
      if (!nextRole.provider && !nextRole.modelId && !nextRole.thinkingLevel && !nextRole.cotInjection) {
        delete next[role];
      } else {
        next[role] = nextRole;
      }
      return next;
    });
  };

  const toggleAdvisorDrawer = (role: AgentRole) => {
    setExpandedAdvisors((prev) => ({ ...prev, [role]: !prev[role] }));
  };

  const clearRole = (role: AgentRole) => {
    setRoleModels((prev) => {
      const next = { ...prev };
      delete next[role];
      return next;
    });
  };

  const handleToggleAdvisorGlobal = async () => {
    if (togglingAdvisorGlobal) return;
    const prev = advisorGlobalEnabled;
    const next = !prev;
    setAdvisorGlobalEnabled(next);
    setTogglingAdvisorGlobal(true);
    try {
      const res = await fetch("/api/settings/agent-models", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ advisorGlobalEnabled: next }),
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          data?: { advisorGlobalEnabled?: boolean };
        };
        const confirmed =
          typeof raw.data?.advisorGlobalEnabled === "boolean"
            ? raw.data.advisorGlobalEnabled
            : next;
        setAdvisorGlobalEnabled(confirmed);
        onFeedback(
          isZh
            ? confirmed
              ? "已开启全局顾问模式总开关"
              : "已关闭全局顾问模式总开关"
            : confirmed
              ? "Global Advisor mode enabled"
              : "Global Advisor mode disabled",
        );
      } else {
        setAdvisorGlobalEnabled(prev);
        onFeedback(isZh ? "顾问总开关保存失败" : "Failed to update Global Advisor switch");
      }
    } catch {
      setAdvisorGlobalEnabled(prev);
      onFeedback(isZh ? "顾问总开关保存失败" : "Failed to update Global Advisor switch");
    } finally {
      setTogglingAdvisorGlobal(false);
    }
  };

  const handlePatchHarnessConfig = async (
    patch: Partial<AgentHarnessConfig>,
    feedbackZh?: string,
    feedbackEn?: string,
  ) => {
    if (savingHarness) return;
    const prev = harnessConfig;
    const next: AgentHarnessConfig = {
      ...prev,
      ...patch,
      earlyCompactRoles: patch.earlyCompactRoles
        ? [...patch.earlyCompactRoles]
        : [...prev.earlyCompactRoles],
    };
    setHarnessConfig(next);
    setSavingHarness(true);
    try {
      const res = await fetch("/api/settings/agent-models", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ harnessConfig: next }),
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          data?: { harnessConfig?: AgentHarnessConfig };
        };
        if (raw.data?.harnessConfig) {
          setHarnessConfig(raw.data.harnessConfig);
        }
        if (feedbackZh || feedbackEn) {
          onFeedback(isZh ? (feedbackZh ?? feedbackEn ?? "") : (feedbackEn ?? feedbackZh ?? ""));
        }
      } else {
        setHarnessConfig(prev);
        onFeedback(isZh ? "Harness 配置保存失败" : "Failed to update Harness settings");
      }
    } catch {
      setHarnessConfig(prev);
      onFeedback(isZh ? "Harness 配置保存失败" : "Failed to update Harness settings");
    } finally {
      setSavingHarness(false);
    }
  };

  const handleToggleCircuitBreaker = async () => {
    if (togglingCircuitBreaker) return;
    const prev = cotCircuitBreakerEnabled;
    const next = !prev;
    setCotCircuitBreakerEnabled(next);
    setTogglingCircuitBreaker(true);
    try {
      const res = await fetch("/api/settings/agent-models", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cotCircuitBreakerEnabled: next }),
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          data?: { cotCircuitBreakerEnabled?: boolean };
        };
        const confirmed =
          typeof raw.data?.cotCircuitBreakerEnabled === "boolean"
            ? raw.data.cotCircuitBreakerEnabled
            : next;
        setCotCircuitBreakerEnabled(confirmed);
        onFeedback(
          isZh
            ? confirmed
              ? "已开启 32k CoT 思考熔断自愈"
              : "已关闭 32k CoT 思考熔断自愈"
            : confirmed
              ? "32k CoT circuit breaker enabled"
              : "32k CoT circuit breaker disabled",
        );
      } else {
        setCotCircuitBreakerEnabled(prev);
        onFeedback(isZh ? "熔断开关保存失败" : "Failed to update circuit breaker");
      }
    } catch {
      setCotCircuitBreakerEnabled(prev);
      onFeedback(isZh ? "熔断开关保存失败" : "Failed to update circuit breaker");
    } finally {
      setTogglingCircuitBreaker(false);
    }
  };

  const handleClearPrefillCache = async (entry: CotPrefillProbeEntry) => {
    const key = `${entry.provider}::${entry.modelId}`;
    if (clearingPrefillKey === key) return;
    setClearingPrefillKey(key);
    try {
      const res = await fetch("/api/settings/agent-models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "clear_prefill_cache",
          provider: entry.provider,
          modelId: entry.modelId,
        }),
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          data?: { prefillCache?: CotPrefillProbeEntry[] };
        };
        if (Array.isArray(raw.data?.prefillCache)) {
          setPrefillCache(raw.data.prefillCache);
        } else {
          setPrefillCache((prev) =>
            prev.filter((e) => !(e.provider === entry.provider && e.modelId === entry.modelId)),
          );
        }
        onFeedback(
          isZh
            ? "已重置该模型预填充嗅探缓存，下次运行将自动重测"
            : "Prefill probe cache cleared; will re-probe on next run",
        );
      } else {
        onFeedback(isZh ? "重置预填充缓存失败" : "Failed to clear prefill cache");
      }
    } finally {
      setClearingPrefillKey(null);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/settings/agent-models", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roleModels,
          activePresetId,
          cotCircuitBreakerEnabled,
          advisorGlobalEnabled,
          harnessConfig,
        }),
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          data?: {
            roleModels?: RoleModelsMap;
            cotCircuitBreakerEnabled?: boolean;
            advisorGlobalEnabled?: boolean;
            harnessConfig?: AgentHarnessConfig;
            presets?: AgentRolePresetItem[];
            activePresetId?: string | null;
          };
        };
        const payload = raw.data;
        if (payload?.roleModels) setRoleModels(payload.roleModels);
        if (typeof payload?.cotCircuitBreakerEnabled === "boolean") {
          setCotCircuitBreakerEnabled(payload.cotCircuitBreakerEnabled);
        }
        if (typeof payload?.advisorGlobalEnabled === "boolean") {
          setAdvisorGlobalEnabled(payload.advisorGlobalEnabled);
        }
        if (payload?.harnessConfig) {
          setHarnessConfig(payload.harnessConfig);
        }
        if (payload?.presets) setPresets(payload.presets);
        if (payload && "activePresetId" in payload) setActivePresetId(payload.activePresetId ?? null);
        onFeedback(isZh ? "已保存 Agent 默认模型配置" : "Agent default models saved");
      } else {
        onFeedback(isZh ? "保存失败" : "Save failed");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSavePreset = async (name: string) => {
    const res = await fetch("/api/settings/agent-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "save_preset",
        name,
        roleModels,
        cotCircuitBreakerEnabled,
        advisorGlobalEnabled,
        harnessConfig,
      }),
    });
    if (res.ok) {
      const raw = (await res.json()) as {
        data?: {
          roleModels?: RoleModelsMap;
          presets?: AgentRolePresetItem[];
          activePresetId?: string | null;
        };
      };
      const payload = raw.data;
      if (payload?.roleModels) setRoleModels(payload.roleModels);
      if (payload?.presets) setPresets(payload.presets);
      setActivePresetId(payload?.activePresetId ?? null);
      onFeedback(isZh ? `已保存方案「${name}」` : `Saved profile "${name}"`);
    }
  };

  const handleApplyPreset = async (id: string) => {
    const res = await fetch("/api/settings/agent-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "apply_preset", id }),
    });
    if (res.ok) {
      const raw = (await res.json()) as {
        data?: {
          roleModels?: RoleModelsMap;
          presets?: AgentRolePresetItem[];
          activePresetId?: string | null;
          preset?: AgentRolePresetItem;
        };
      };
      const payload = raw.data;
      if (payload?.roleModels) setRoleModels(payload.roleModels);
      if (payload?.presets) setPresets(payload.presets);
      setActivePresetId(payload?.activePresetId ?? null);
      onFeedback(
        isZh
          ? `已切换到方案「${payload?.preset?.name ?? ""}」`
          : `Switched to "${payload?.preset?.name ?? ""}"`,
      );
    }
  };

  const handleDeletePreset = async (id: string) => {
    const res = await fetch("/api/settings/agent-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete_preset", id }),
    });
    if (res.ok) {
      const raw = (await res.json()) as {
        data?: { presets?: AgentRolePresetItem[]; activePresetId?: string | null };
      };
      setPresets(raw.data?.presets ?? []);
      setActivePresetId(raw.data?.activePresetId ?? null);
      onFeedback(isZh ? "已删除配置方案" : "Profile deleted");
    }
  };

  const presetItems = useMemo<ConfigPresetItem[]>(
    () =>
      presets.map((p) => ({
        id: p.id,
        name: p.name,
        summary: summarizeRoleModels(p.roleModels),
        updatedAt: p.updatedAt,
      })),
    [presets],
  );

  return (
    <div className="space-y-4">
      <ConfigPresetsBar
        title={isZh ? "Agent 角色默认模型" : "Agent Role Default Models"}
        description={
          isZh
            ? "按 SCH（原理图）与 PCB（印制板）两大工程域独立指定角色默认模型、思考等级与 CoT 注入档位；PCB 角色完全独立，绝不回退原理图脚本模型。"
            : "Assign independent default models, thinking levels, and CoT injection modes for SCH and PCB agent roles; PCB roles never fall back to SCH script."
        }
        isZh={isZh}
        saving={saving}
        onSave={handleSave}
        onRefresh={load}
        refreshing={loading}
        presets={presetItems}
        activePresetId={activePresetId}
        onApplyPreset={handleApplyPreset}
        onSavePreset={handleSavePreset}
        onDeletePreset={handleDeletePreset}
        placeholderZh="输入方案名，如 Mistral 视觉 / GLM+DS 省钱"
        placeholderEn="Profile name, e.g. Mistral + DS"
      />

      {/* Global 32k CoT Circuit Breaker Safety Net */}
      <div
        data-cot-circuit-breaker=""
        className={cn(
          "flex items-center justify-between gap-3 rounded-2xl border px-3.5 py-3 transition-colors",
          cotCircuitBreakerEnabled
            ? "border-warning/35 bg-warning/[0.06]"
            : "border-line-strong/80 bg-app/55",
        )}
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            className={cn(
              "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border",
              cotCircuitBreakerEnabled
                ? "border-warning/30 bg-warning/15 text-warning"
                : "border-line-strong/70 bg-raised/70 text-fg-muted",
            )}
          >
            <Zap size={14} />
          </span>
          <div className="min-w-0">
            <div className="text-[12.5px] font-semibold text-fg">
              {isZh
                ? "32k CoT 思考熔断自愈（全局安全底线）"
                : "32k CoT Circuit Breaker & Auto-Rerun (Global Safety Net)"}
            </div>
            <p className="mt-0.5 text-[11px] leading-relaxed text-fg-subtle">
              {isZh
                ? "单步思考超过 32k token（或流式卡死）时自动中止、折叠残片并注入收束令重跑（每阶段最多 2 次），与下方各角色 CoT 注入档位独立开关，默认开启。"
                : "Auto-aborts, folds partial reasoning fragments, and re-runs with a convergence anchor if single-step reasoning exceeds 32k tokens or stalls (up to 2x per stage). Independent of per-role CoT modes; enabled by default."}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span
            className={cn(
              "text-[11px] font-medium",
              cotCircuitBreakerEnabled ? "text-warning" : "text-fg-faint",
            )}
          >
            {cotCircuitBreakerEnabled
              ? isZh
                ? "已开启"
                : "On"
              : isZh
                ? "已关闭"
                : "Off"}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={cotCircuitBreakerEnabled}
            aria-label={
              isZh
                ? "32k CoT 思考熔断自愈（全局安全底线）"
                : "32k CoT Circuit Breaker & Auto-Rerun (Global Safety Net)"
            }
            disabled={togglingCircuitBreaker}
            onClick={() => void handleToggleCircuitBreaker()}
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-warning/40 disabled:opacity-60",
              cotCircuitBreakerEnabled
                ? "border-warning/60 bg-warning/85"
                : "border-line-strong bg-raised",
            )}
          >
            <span
              className={cn(
                "pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform",
                cotCircuitBreakerEnabled ? "translate-x-[18px]" : "translate-x-[2px]",
              )}
            />
          </button>
        </div>
      </div>

      {/* Harness Efficiency Engine & Global Advisor Master Control */}
      <div
        data-harness-panel=""
        className="space-y-3 rounded-2xl border border-line-strong/80 bg-app/55 p-3.5"
      >
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/30 bg-accent/15 text-accent">
              <Cpu size={14} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] font-semibold text-fg">
                  {isZh
                    ? "Harness 效率引擎 & 顾问总控"
                    : "Harness Efficiency Engine & Advisor Master Control"}
                </span>
                <span
                  className={cn(
                    "rounded-md border px-1.5 py-0.5 text-[10px] font-medium",
                    advisorGlobalEnabled
                      ? "border-accent/35 bg-accent/12 text-accent"
                      : "border-line-strong/70 bg-raised/70 text-fg-faint",
                  )}
                >
                  {advisorGlobalEnabled
                    ? isZh
                      ? `顾问已启用 · ${configuredAdvisorCount} 个角色`
                      : `Advisor On · ${configuredAdvisorCount} roles`
                    : isZh
                      ? "顾问全局关闭（零开销）"
                      : "Advisor Off (Zero overhead)"}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-fg-subtle">
                {isZh
                  ? "统一管理只读双模顾问总开关、WindowFreeze 前缀缓存冻结、提前上下文压缩门限与外部 EDA 约束账本；保存后实时原子同步至 pi-home。"
                  : "Manage the read-only dual-mode Advisor master switch, WindowFreeze prompt-cache locking, early context compaction threshold, and external EDA constraint ledger; synced atomically to pi-home."}
              </p>
            </div>
          </div>
        </div>

        {/* 90/10 Heterogeneous Model Pairing Guidance */}
        <div className="flex items-start gap-2 rounded-xl border border-info/25 bg-info/[0.06] px-3 py-2 text-[11px] leading-relaxed text-fg-muted">
          <Sparkles size={13} className="mt-0.5 shrink-0 text-info" />
          <div>
            <span className="font-semibold text-info">
              {isZh ? "90/10 异构配对指引：" : "90/10 Model-Pairing Tip: "}
            </span>
            {isZh
              ? "高频执行角色（脚本 / PCB 布局 / PCB 编排）主模型选用高速高性价比模型完成 90% 常规步骤；顾问槽位绑定旗舰强推理 / 多模态模型，在关键 10% 巡检与策略停滞点纯只读介入纠偏，显著降本增效。"
              : "Run fast, cost-effective models on execution roles (Script / PCB Layout / PCB Orchestrator) for 90% of steps, and pair a flagship reasoning/vision model in the read-only Advisor slot for the critical 10% reviews & deadlock breakthroughs."}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {/* 1. Global Advisor Switch */}
          <div className="flex items-start justify-between gap-2.5 rounded-xl border border-line-strong/70 bg-panel/60 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-fg">
                {isZh ? "全局顾问模式总开关" : "Global Advisor Switch"}
              </div>
              <p className="mt-0.5 text-[10.5px] leading-relaxed text-fg-subtle">
                {isZh
                  ? "默认关闭；开启后，下方已配置顾问模型的角色将按模式启用 eda_advisor 与定时/步数/停滞巡检。"
                  : "Off by default. When enabled, roles with an advisor model run eda_advisor and proactive/stall reviews."}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              data-harness-switch="advisorGlobal"
              aria-checked={advisorGlobalEnabled}
              aria-label={isZh ? "全局顾问模式总开关" : "Global Advisor Switch"}
              disabled={togglingAdvisorGlobal}
              onClick={() => void handleToggleAdvisorGlobal()}
              className={cn(
                "relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60",
                advisorGlobalEnabled
                  ? "border-accent/60 bg-accent/85"
                  : "border-line-strong bg-raised",
              )}
            >
              <span
                className={cn(
                  "pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform",
                  advisorGlobalEnabled ? "translate-x-[18px]" : "translate-x-[2px]",
                )}
              />
            </button>
          </div>

          {/* 2. WindowFreeze Switch */}
          <div className="flex items-start justify-between gap-2.5 rounded-xl border border-line-strong/70 bg-panel/60 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-fg">
                {isZh ? "WindowFreeze 工具前缀冻结" : "WindowFreeze Prefix Lock"}
              </div>
              <p className="mt-0.5 text-[10.5px] leading-relaxed text-fg-subtle">
                {isZh
                  ? "每个压缩窗口内冻结工具清单，中途改配置仅在尾部发通知，防止击穿 Prompt Cache。"
                  : "Freezes active tool declarations per compaction window; mid-window changes emit a trailing notice to protect Prompt Cache."}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              data-harness-switch="windowFreeze"
              aria-checked={harnessConfig.windowFreezeEnabled}
              aria-label={isZh ? "WindowFreeze 工具前缀冻结" : "WindowFreeze Prefix Lock"}
              disabled={savingHarness}
              onClick={() =>
                void handlePatchHarnessConfig(
                  { windowFreezeEnabled: !harnessConfig.windowFreezeEnabled },
                  !harnessConfig.windowFreezeEnabled
                    ? "已开启 WindowFreeze 前缀冻结"
                    : "已关闭 WindowFreeze 前缀冻结",
                  !harnessConfig.windowFreezeEnabled
                    ? "WindowFreeze enabled"
                    : "WindowFreeze disabled",
                )
              }
              className={cn(
                "relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-success/40 disabled:opacity-60",
                harnessConfig.windowFreezeEnabled
                  ? "border-success/60 bg-success/85"
                  : "border-line-strong bg-raised",
              )}
            >
              <span
                className={cn(
                  "pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform",
                  harnessConfig.windowFreezeEnabled ? "translate-x-[18px]" : "translate-x-[2px]",
                )}
              />
            </button>
          </div>

          {/* 3. Early Compaction 0.60 Ratio + Toggle */}
          <div className="space-y-2 rounded-xl border border-line-strong/70 bg-panel/60 px-3 py-2.5">
            <div className="flex items-start justify-between gap-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-fg">
                  <span>{isZh ? "提前压缩引擎 (Early Compact)" : "Early Compaction"}</span>
                  <span className="rounded border border-accent/30 bg-accent/10 px-1.5 py-px font-mono text-[10.5px] text-accent">
                    {Math.round(harnessConfig.earlyCompactRatio * 100)}% (
                    {harnessConfig.earlyCompactRatio.toFixed(2)})
                  </span>
                </div>
                <p className="mt-0.5 text-[10.5px] leading-relaxed text-fg-subtle">
                  {isZh
                    ? "长程角色上下文达到软线即在空闲边界提前压缩（推荐 0.60），避开高尾段重读税。"
                    : "Triggers compaction on long-horizon roles at an idle boundary once context reaches the soft ratio (0.60 recommended)."}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                data-harness-switch="earlyCompact"
                aria-checked={harnessConfig.earlyCompactEnabled}
                aria-label={isZh ? "提前压缩引擎 (Early Compact)" : "Early Compaction"}
                disabled={savingHarness}
                onClick={() =>
                  void handlePatchHarnessConfig(
                    { earlyCompactEnabled: !harnessConfig.earlyCompactEnabled },
                    !harnessConfig.earlyCompactEnabled
                      ? "已开启提前上下文压缩"
                      : "已关闭提前上下文压缩",
                    !harnessConfig.earlyCompactEnabled
                      ? "Early compaction enabled"
                      : "Early compaction disabled",
                  )
                }
                className={cn(
                  "relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-60",
                  harnessConfig.earlyCompactEnabled
                    ? "border-accent/60 bg-accent/85"
                    : "border-line-strong bg-raised",
                )}
              >
                <span
                  className={cn(
                    "pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform",
                    harnessConfig.earlyCompactEnabled ? "translate-x-[18px]" : "translate-x-[2px]",
                  )}
                />
              </button>
            </div>
            {harnessConfig.earlyCompactEnabled && (
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <input
                  type="range"
                  min={0.35}
                  max={0.9}
                  step={0.05}
                  aria-label={isZh ? "提前压缩阈值比例" : "Early compaction threshold ratio"}
                  data-harness-ratio-input=""
                  value={harnessConfig.earlyCompactRatio}
                  onChange={(e) => {
                    const nextVal = Math.round(Number(e.target.value) * 100) / 100;
                    if (Number.isFinite(nextVal)) {
                      setHarnessConfig((prev) => ({ ...prev, earlyCompactRatio: nextVal }));
                    }
                  }}
                  onMouseUp={(e) => {
                    const nextVal = Math.round(Number((e.target as HTMLInputElement).value) * 100) / 100;
                    if (Number.isFinite(nextVal)) {
                      void handlePatchHarnessConfig(
                        { earlyCompactRatio: nextVal },
                        `提前压缩阈值已设为 ${nextVal.toFixed(2)}`,
                        `Early compaction ratio set to ${nextVal.toFixed(2)}`,
                      );
                    }
                  }}
                  className="h-1.5 flex-1 cursor-pointer accent-accent"
                />
                <div className="flex items-center gap-1">
                  {EARLY_COMPACT_RATIO_PRESETS.map((preset) => {
                    const active = Math.abs(harnessConfig.earlyCompactRatio - preset) < 0.005;
                    return (
                      <button
                        key={preset}
                        type="button"
                        data-harness-ratio-preset={preset.toFixed(2)}
                        disabled={savingHarness}
                        onClick={() =>
                          void handlePatchHarnessConfig(
                            { earlyCompactRatio: preset },
                            `提前压缩阈值已设为 ${preset.toFixed(2)}`,
                            `Early compaction ratio set to ${preset.toFixed(2)}`,
                          )
                        }
                        className={cn(
                          "rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition",
                          active
                            ? "border-accent/50 bg-accent/15 font-semibold text-accent"
                            : "border-line-strong/70 bg-app/60 text-fg-subtle hover:bg-raised hover:text-fg",
                        )}
                      >
                        {preset.toFixed(2)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 4. External Constraint Ledger Toggle */}
          <div className="flex items-start justify-between gap-2.5 rounded-xl border border-line-strong/70 bg-panel/60 px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-fg">
                {isZh ? "外部 EDA 约束账本 (≤500 tok)" : "External EDA Constraint Ledger"}
              </div>
              <p className="mt-0.5 text-[10.5px] leading-relaxed text-fg-subtle">
                {isZh
                  ? "压缩前自动提炼板框/层数/DNP/已证伪路线写入 .eda-agent/constraint-ledger.md，并透传原会话路径供按需 read 回查。"
                  : "Before compaction, persists outline/layers/DNP/dead-ends to .eda-agent/constraint-ledger.md and passes the transcript path for on-demand read."}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              data-harness-switch="constraintLedger"
              aria-checked={harnessConfig.constraintLedgerEnabled}
              aria-label={isZh ? "外部 EDA 约束账本 (≤500 tok)" : "External EDA Constraint Ledger"}
              disabled={savingHarness}
              onClick={() =>
                void handlePatchHarnessConfig(
                  { constraintLedgerEnabled: !harnessConfig.constraintLedgerEnabled },
                  !harnessConfig.constraintLedgerEnabled
                    ? "已开启外部 EDA 约束账本"
                    : "已关闭外部 EDA 约束账本",
                  !harnessConfig.constraintLedgerEnabled
                    ? "Constraint Ledger enabled"
                    : "Constraint Ledger disabled",
                )
              }
              className={cn(
                "relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-success/40 disabled:opacity-60",
                harnessConfig.constraintLedgerEnabled
                  ? "border-success/60 bg-success/85"
                  : "border-line-strong bg-raised",
              )}
            >
              <span
                className={cn(
                  "pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform",
                  harnessConfig.constraintLedgerEnabled ? "translate-x-[18px]" : "translate-x-[2px]",
                )}
              />
            </button>
          </div>
        </div>
      </div>

      {(["sch", "pcb"] as const).map((domain) => {
        const domainRoles = ROLE_META.filter((r) => r.domain === domain);
        const isPcb = domain === "pcb";
        return (
          <div key={domain} className="space-y-2.5" data-role-domain={domain}>
            <div className="flex items-center gap-2 pt-1">
              {isPcb ? (
                <CircuitBoard size={14} className="shrink-0 text-success" />
              ) : (
                <FileCode2 size={14} className="shrink-0 text-info" />
              )}
              <span
                className={cn(
                  "font-mono text-[11px] font-semibold uppercase tracking-wider",
                  isPcb ? "text-success" : "text-info",
                )}
              >
                {isPcb ? "PCB" : "SCH"}
              </span>
              <span className="text-[12px] font-medium text-fg-secondary">
                {isPcb
                  ? isZh
                    ? "印制板设计角色（P1–P5 独立配置 · 交接建档已合并至 S4 · 不回退脚本角色）"
                    : "PCB Design Roles (P1–P5 independent config · handoff unified into S4 · no script fallback)"
                  : isZh
                    ? "原理图与全链路调度角色"
                    : "Orchestrator & Schematic Roles"}
              </span>
            </div>
            {domainRoles.map((role) => {
          const pref = roleModels[role.id];
          const curProvider = pref?.provider ?? "";
          const curModelId = pref?.modelId ?? "";
          const curThinking = pref?.thinkingLevel ?? "";
          const curCot = pref?.cotInjection ?? "";
          const roleDefaultCot: CotInjectionMode =
            defaultCotByRole[role.id] ?? DEFAULT_COT_INJECTION_BY_ROLE[role.id] ?? "off";
          const effectiveCot: CotInjectionMode = curCot || roleDefaultCot;
          const cotOptions = buildCotOptions(roleDefaultCot, isZh);
          const matchedPreset = availableModels.find(
            (m) => m.provider === curProvider && m.id === curModelId,
          );
          const prefillEntry = findPrefillProbeEntry(
            prefillCache,
            curProvider,
            curModelId,
            curThinking,
            matchedPreset?.reasoning,
          );
          const prefillClearKey = prefillEntry
            ? `${prefillEntry.provider}::${prefillEntry.modelId}`
            : null;
          // A configured model that is no longer in the list still shows (and
          // survives a save) instead of silently reverting to the default.
          const currentModel: PiModel | null = matchedPreset
            ? {
                id: matchedPreset.id,
                name: matchedPreset.name,
                provider: matchedPreset.provider,
                reasoning: matchedPreset.reasoning,
                input: matchedPreset.input,
                supportsVision: matchedPreset.supportsVision,
                supportsPdf: matchedPreset.supportsPdf,
                thinkingLevels: matchedPreset.thinkingLevels,
                contextWindow: matchedPreset.contextWindow,
              }
            : curModelId
              ? {
                  id: curModelId,
                  name: `${curProvider ? `${curProvider} / ` : ""}${curModelId}`,
                  provider: curProvider,
                }
              : null;
          const modelThinkingLevels = matchedPreset?.thinkingLevels;
          const noThinkingSupported =
            Array.isArray(modelThinkingLevels) &&
            modelThinkingLevels.length === 1 &&
            modelThinkingLevels[0] === "off";
          const allowedThinkingOptions =
            Array.isArray(modelThinkingLevels) && modelThinkingLevels.length > 0
              ? [
                  {
                    value: "",
                    zh: noThinkingSupported ? "默认（该模型不支持思考）" : "默认思考等级",
                    en: noThinkingSupported ? "Default (No reasoning)" : "Default thinking",
                  },
                  ...modelThinkingLevels.map((lv) => ({
                    value: lv,
                    zh: thinkingLabel(lv, true),
                    en: thinkingLabel(lv, false),
                  })),
                ]
              : THINKING_OPTIONS;
          const effectiveThinkingOptions =
            curThinking && !allowedThinkingOptions.some((o) => o.value === curThinking)
              ? [
                  ...allowedThinkingOptions,
                  {
                    value: curThinking,
                    zh: `${thinkingLabel(curThinking, true)}（当前模型可能不支持）`,
                    en: `${thinkingLabel(curThinking, false)} (unsupported?)`,
                  },
                ]
              : allowedThinkingOptions;
          const inheritsParent =
            role.id === "selection" || role.id === "script" || role.id === "audit";
          const supportsAdvisor = ADVISOR_CAPABLE_ROLE_SET.has(role.id);
          const curAdvisor = pref?.advisor;
          const advisorDraft: RoleAdvisorPref = curAdvisor ?? DEFAULT_ROLE_ADVISOR_CONFIG;
          const advisorOpen = Boolean(expandedAdvisors[role.id]);
          const advisorSummary = formatAdvisorSummary(curAdvisor, advisorGlobalEnabled, isZh);
          const matchedAdvisorModel = availableModels.find(
            (m) => m.provider === advisorDraft.provider && m.id === advisorDraft.modelId,
          );
          const currentAdvisorModel: PiModel | null = matchedAdvisorModel
            ? {
                id: matchedAdvisorModel.id,
                name: matchedAdvisorModel.name,
                provider: matchedAdvisorModel.provider,
                reasoning: matchedAdvisorModel.reasoning,
                input: matchedAdvisorModel.input,
                supportsVision: matchedAdvisorModel.supportsVision,
                supportsPdf: matchedAdvisorModel.supportsPdf,
                thinkingLevels: matchedAdvisorModel.thinkingLevels,
                contextWindow: matchedAdvisorModel.contextWindow,
              }
            : advisorDraft.modelId
              ? {
                  id: advisorDraft.modelId,
                  name: `${advisorDraft.provider ? `${advisorDraft.provider} / ` : ""}${advisorDraft.modelId}`,
                  provider: advisorDraft.provider,
                }
              : null;
          const advThinkingLevels = matchedAdvisorModel?.thinkingLevels;
          const advAllowedThinking =
            Array.isArray(advThinkingLevels) && advThinkingLevels.length > 0
              ? [
                  { value: "", zh: "默认思考等级", en: "Default thinking" },
                  ...advThinkingLevels.map((lv) => ({
                    value: lv,
                    zh: thinkingLabel(lv, true),
                    en: thinkingLabel(lv, false),
                  })),
                ]
              : THINKING_OPTIONS;
          const advThinkingVal = advisorDraft.thinkingLevel ?? "";
          const advEffectiveThinkingOptions =
            advThinkingVal && !advAllowedThinking.some((o) => o.value === advThinkingVal)
              ? [
                  ...advAllowedThinking,
                  {
                    value: advThinkingVal,
                    zh: `${thinkingLabel(advThinkingVal, true)}（当前模型可能不支持）`,
                    en: `${thinkingLabel(advThinkingVal, false)} (unsupported?)`,
                  },
                ]
              : advAllowedThinking;

          return (
            <div
              key={role.id}
              className="rounded-2xl border border-line-strong/80 bg-app/55 p-3.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span
                      className={cn(
                        "rounded border px-1.5 py-0.5 text-[10.5px] font-medium",
                        role.badgeCls,
                      )}
                    >
                      {isZh ? role.zh : role.en}
                    </span>
                    <span className="font-mono text-[11px] text-fg-faint">{role.id}</span>
                  </div>
                  <p className="mt-1 text-[11.5px] text-fg-subtle">
                    {isZh ? role.descZh : role.descEn}
                  </p>
                </div>
                {(curProvider || curModelId || curThinking || curCot || curAdvisor) && (
                  <button
                    type="button"
                    onClick={() => clearRole(role.id)}
                    title={isZh ? "恢复默认" : "Reset to default"}
                    className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-fg-subtle transition hover:bg-raised hover:text-fg"
                  >
                    <RotateCcw size={11} />
                    {isZh ? "清空" : "Reset"}
                  </button>
                )}
              </div>

              <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-12">
                {/* Model: chosen from the configured list, never typed. */}
                <div className="sm:col-span-6">
                  <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                    {isZh ? "默认模型" : "Model"}
                  </div>
                  <ModelPicker
                    models={pickerModels}
                    current={currentModel}
                    thinkingLevels={[]}
                    placement="auto"
                    fullWidth
                    emptyLabel={
                      isZh
                        ? `— 遵循默认（${inheritsParent ? "继承父会话" : "Pi 全局"}）—`
                        : "— Inherit / Default —"
                    }
                    clearLabel={isZh ? "恢复默认（留空）" : "Use default (blank)"}
                    emptyMessage={
                      isZh
                        ? "模型列表为空，请点右上角「刷新模型列表」"
                        : "No models yet — use Refresh above"
                    }
                    onClear={() => updateRole(role.id, { provider: "", modelId: "" })}
                    onPick={(m) => {
                      const nextLevels = m.thinkingLevels;
                      const keepThinking =
                        !curThinking ||
                        !Array.isArray(nextLevels) ||
                        nextLevels.length === 0 ||
                        nextLevels.includes(curThinking);
                      updateRole(role.id, {
                        provider: m.provider ?? "",
                        modelId: m.id,
                        ...(keepThinking ? {} : { thinkingLevel: undefined }),
                      });
                    }}
                  />
                </div>

                {/* Thinking level (filtered to model's real supported effort levels) */}
                <div className="sm:col-span-3">
                  <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                    {isZh ? "思考等级" : "Thinking"}
                  </div>
                  <SelectDropdown
                    value={curThinking}
                    onChange={(v) =>
                      updateRole(role.id, { thinkingLevel: v || undefined })
                    }
                    options={effectiveThinkingOptions.map((opt) => ({
                      value: opt.value,
                      label: isZh ? opt.zh : opt.en,
                    }))}
                    ariaLabel={isZh ? `${role.zh} 思考等级` : `${role.en} thinking level`}
                    buttonClassName="text-[12px]"
                  />
                </div>

                {/* Per-role 4-level CoT injection mode */}
                <div className="sm:col-span-3">
                  <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                    {isZh ? "注入 CoT" : "Inject CoT"}
                  </div>
                  <SelectDropdown
                    value={curCot}
                    onChange={(v) =>
                      updateRole(role.id, {
                        cotInjection: (v || undefined) as CotInjectionMode | undefined,
                      })
                    }
                    options={cotOptions}
                    ariaLabel={isZh ? `${role.zh} 注入 CoT` : `${role.en} Inject CoT`}
                    title={isZh ? "选择此角色的 CoT 注入档位" : "Select CoT injection mode for this role"}
                    buttonClassName="text-[12px]"
                  />
                </div>
              </div>

              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-fg-faint">
                <span>{isZh ? role.fallbackHintZh : role.fallbackHintEn}</span>
                {prefillEntry ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span
                      title={prefillEntry.reason ?? prefillEntry.status}
                      className={cn(
                        "inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium",
                        prefillEntry.status === "unsupported"
                          ? "border-info/30 bg-info/10 text-info"
                          : "border-success/30 bg-success/10 text-success",
                      )}
                    >
                      {prefillEntry.status === "unsupported"
                        ? isZh
                          ? "预填充：不支持（走三段尾锚）"
                          : "Prefill: Unsupported (3-Anchor)"
                        : isZh
                          ? "预填充：已支持"
                          : "Prefill: Supported"}
                    </span>
                    <button
                      type="button"
                      disabled={clearingPrefillKey === prefillClearKey}
                      onClick={() => void handleClearPrefillCache(prefillEntry)}
                      title={
                        isZh
                          ? "清除该模型预填充缓存并在下次运行重新嗅探"
                          : "Clear prefill cache and re-probe on next run"
                      }
                      className="inline-flex items-center gap-0.5 rounded-md border border-line-strong/70 bg-panel px-1.5 py-0.5 text-[10px] text-fg-subtle transition hover:bg-raised hover:text-fg disabled:opacity-50"
                    >
                      <RefreshCw
                        size={10}
                        className={cn(clearingPrefillKey === prefillClearKey && "animate-spin")}
                      />
                      {isZh ? "重测" : "Re-probe"}
                    </button>
                  </div>
                ) : effectiveCot === "prefill" ? (
                  <span className="shrink-0 text-[10px] text-fg-muted">
                    {isZh ? "预填充：首次运行自动嗅探" : "Prefill: Auto-probed on first run"}
                  </span>
                ) : null}
              </div>

              {supportsAdvisor && (
                <div className="mt-2.5 border-t border-line/70 pt-2">
                  <button
                    type="button"
                    data-advisor-drawer-toggle={role.id}
                    aria-expanded={advisorOpen}
                    onClick={() => toggleAdvisorDrawer(role.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-xl px-2 py-1 text-left transition hover:bg-raised/60"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Compass
                        size={13}
                        className={cn(
                          "shrink-0",
                          advisorSummary.active ? "text-indigo-500 dark:text-indigo-300" : "text-fg-faint",
                        )}
                      />
                      <span className="text-[11.5px] font-medium text-fg-secondary">
                        {isZh ? "顾问模式 (Advisor)" : "Advisor Mode"}
                      </span>
                      <span
                        className={cn(
                          "max-w-[340px] truncate rounded-md border px-1.5 py-px font-mono text-[10px]",
                          advisorSummary.active
                            ? "border-indigo-500/35 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300"
                            : "border-line-strong/60 bg-panel/60 text-fg-faint",
                        )}
                      >
                        {advisorSummary.label}
                      </span>
                    </div>
                    <ChevronDown
                      size={13}
                      className={cn(
                        "shrink-0 text-fg-faint transition-transform duration-150",
                        advisorOpen && "rotate-180 text-accent",
                      )}
                    />
                  </button>

                  {advisorOpen && (
                    <div
                      data-advisor-drawer={role.id}
                      className="mt-2 space-y-2.5 rounded-xl border border-indigo-500/25 bg-indigo-500/[0.04] p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            role="switch"
                            data-role-advisor-switch={role.id}
                            aria-checked={advisorDraft.enabled}
                            aria-label={
                              isZh ? `${role.zh} 启用顾问模式` : `${role.en} enable advisor`
                            }
                            onClick={() =>
                              updateRoleAdvisor(role.id, {
                                enabled: !advisorDraft.enabled,
                                mode:
                                  !advisorDraft.enabled && advisorDraft.mode === "off"
                                    ? "hybrid"
                                    : advisorDraft.mode,
                              })
                            }
                            className={cn(
                              "relative inline-flex h-4.5 w-8 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                              advisorDraft.enabled
                                ? "border-indigo-500/60 bg-indigo-500/85"
                                : "border-line-strong bg-raised",
                            )}
                          >
                            <span
                              className={cn(
                                "pointer-events-none inline-block h-3 w-3 rounded-full bg-white shadow-sm transition-transform",
                                advisorDraft.enabled ? "translate-x-[15px]" : "translate-x-[2px]",
                              )}
                            />
                          </button>
                          <span className="text-[11.5px] font-medium text-fg">
                            {isZh ? "为此角色启用只读顾问" : "Enable read-only Advisor for this role"}
                          </span>
                        </div>
                        {curAdvisor && (
                          <button
                            type="button"
                            onClick={() => clearRoleAdvisor(role.id)}
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-subtle transition hover:bg-raised hover:text-fg"
                          >
                            <RotateCcw size={10} />
                            {isZh ? "清除顾问" : "Clear Advisor"}
                          </button>
                        )}
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                        <div className="sm:col-span-6">
                          <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                            {isZh ? "顾问模型（旗舰强推理 / 视觉）" : "Advisor Model (Flagship / Vision)"}
                          </div>
                          <ModelPicker
                            models={pickerModels}
                            current={currentAdvisorModel}
                            thinkingLevels={[]}
                            placement="auto"
                            fullWidth
                            emptyLabel={
                              isZh ? "— 选择独立顾问模型（无静默回退）—" : "— Select Advisor Model —"
                            }
                            clearLabel={isZh ? "清空顾问模型" : "Clear advisor model"}
                            emptyMessage={
                              isZh
                                ? "模型列表为空，请点右上角刷新"
                                : "No models yet — click Refresh above"
                            }
                            onClear={() =>
                              updateRoleAdvisor(role.id, {
                                provider: "",
                                modelId: "",
                                enabled: false,
                              })
                            }
                            onPick={(m) => {
                              const nextLevels = m.thinkingLevels;
                              const keepThinking =
                                !advThinkingVal ||
                                !Array.isArray(nextLevels) ||
                                nextLevels.length === 0 ||
                                nextLevels.includes(advThinkingVal);
                              updateRoleAdvisor(role.id, {
                                provider: m.provider ?? "",
                                modelId: m.id,
                                enabled: curAdvisor ? advisorDraft.enabled : true,
                                mode: advisorDraft.mode === "off" ? "hybrid" : advisorDraft.mode,
                                ...(keepThinking ? {} : { thinkingLevel: undefined }),
                              });
                            }}
                          />
                        </div>

                        <div className="sm:col-span-3">
                          <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                            {isZh ? "顾问思考等级" : "Advisor Thinking"}
                          </div>
                          <SelectDropdown
                            value={advThinkingVal}
                            onChange={(v) =>
                              updateRoleAdvisor(role.id, { thinkingLevel: v || undefined })
                            }
                            options={advEffectiveThinkingOptions.map((opt) => ({
                              value: opt.value,
                              label: isZh ? opt.zh : opt.en,
                            }))}
                            ariaLabel={
                              isZh ? `${role.zh} 顾问思考等级` : `${role.en} advisor thinking level`
                            }
                            buttonClassName="text-[12px]"
                          />
                        </div>

                        <div className="sm:col-span-3">
                          <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                            {isZh ? "顾问介入模式" : "Advisor Mode"}
                          </div>
                          <SelectDropdown
                            value={advisorDraft.mode}
                            onChange={(v) =>
                              updateRoleAdvisor(role.id, { mode: v as AdvisorMode })
                            }
                            options={buildAdvisorModeOptions(isZh)}
                            ariaLabel={
                              isZh ? `${role.zh} 顾问介入模式` : `${role.en} advisor mode`
                            }
                            buttonClassName="text-[12px]"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                        <div className="sm:col-span-4">
                          <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                            {isZh ? "巡检调度方式" : "Review Schedule"}
                          </div>
                          <SelectDropdown
                            value={advisorDraft.reviewSchedule}
                            disabled={advisorDraft.mode === "tool" || advisorDraft.mode === "off"}
                            onChange={(v) =>
                              updateRoleAdvisor(role.id, {
                                reviewSchedule: v as AdvisorReviewSchedule,
                              })
                            }
                            options={buildAdvisorScheduleOptions(isZh)}
                            ariaLabel={
                              isZh ? `${role.zh} 顾问巡检调度` : `${role.en} advisor review schedule`
                            }
                            buttonClassName="text-[12px]"
                          />
                        </div>

                        <div className="sm:col-span-4">
                          {advisorDraft.reviewSchedule === "steps" ? (
                            <>
                              <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                                {isZh ? "巡检步数间隔 (1–200)" : "Review Every N Steps (1–200)"}
                              </div>
                              <input
                                type="number"
                                min={1}
                                max={200}
                                step={1}
                                data-advisor-steps-input={role.id}
                                aria-label={
                                  isZh ? `${role.zh} 巡检步数间隔` : `${role.en} review every steps`
                                }
                                disabled={
                                  advisorDraft.mode === "tool" || advisorDraft.mode === "off"
                                }
                                value={advisorDraft.reviewEverySteps}
                                onChange={(e) => {
                                  const raw = Number(e.target.value);
                                  if (Number.isFinite(raw)) {
                                    updateRoleAdvisor(role.id, {
                                      reviewEverySteps: Math.min(200, Math.max(1, Math.round(raw))),
                                    });
                                  }
                                }}
                                className="w-full rounded-xl border border-line-strong/80 bg-panel px-3 py-1.5 font-mono text-[12px] text-fg focus:border-accent/60 focus:outline-none disabled:opacity-50"
                              />
                            </>
                          ) : (
                            <>
                              <div className="mb-1 text-[10.5px] font-medium text-fg-faint">
                                {isZh ? "定时巡检间隔（秒）" : "Review Interval (seconds)"}
                              </div>
                              <input
                                type="number"
                                min={10}
                                max={3600}
                                step={10}
                                data-advisor-interval-input={role.id}
                                aria-label={
                                  isZh ? `${role.zh} 定时巡检间隔` : `${role.en} review interval`
                                }
                                disabled={
                                  advisorDraft.mode === "tool" || advisorDraft.mode === "off"
                                }
                                value={Math.round(advisorDraft.reviewIntervalMs / 1000)}
                                onChange={(e) => {
                                  const raw = Number(e.target.value);
                                  if (Number.isFinite(raw) && raw >= 1) {
                                    updateRoleAdvisor(role.id, {
                                      reviewIntervalMs: Math.min(
                                        3_600_000,
                                        Math.max(10_000, Math.round(raw) * 1000),
                                      ),
                                    });
                                  }
                                }}
                                className="w-full rounded-xl border border-line-strong/80 bg-panel px-3 py-1.5 font-mono text-[12px] text-fg focus:border-accent/60 focus:outline-none disabled:opacity-50"
                              />
                            </>
                          )}
                        </div>

                        <div className="flex items-end sm:col-span-4">
                          <div className="flex w-full items-center justify-between gap-2 rounded-xl border border-line-strong/70 bg-panel/70 px-2.5 py-1.5">
                            <span className="text-[11px] text-fg-secondary">
                              {isZh ? "策略停滞自动巡检" : "Stall Auto-Trigger"}
                            </span>
                            <button
                              type="button"
                              role="switch"
                              data-advisor-stall-switch={role.id}
                              aria-checked={advisorDraft.stallTriggerEnabled}
                              aria-label={
                                isZh ? `${role.zh} 策略停滞自动巡检` : `${role.en} stall auto-trigger`
                              }
                              disabled={
                                advisorDraft.mode === "tool" || advisorDraft.mode === "off"
                              }
                              onClick={() =>
                                updateRoleAdvisor(role.id, {
                                  stallTriggerEnabled: !advisorDraft.stallTriggerEnabled,
                                })
                              }
                              className={cn(
                                "relative inline-flex h-4.5 w-8 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-50",
                                advisorDraft.stallTriggerEnabled
                                  ? "border-indigo-500/60 bg-indigo-500/85"
                                  : "border-line-strong bg-raised",
                              )}
                            >
                              <span
                                className={cn(
                                  "pointer-events-none inline-block h-3 w-3 rounded-full bg-white shadow-sm transition-transform",
                                  advisorDraft.stallTriggerEnabled
                                    ? "translate-x-[15px]"
                                    : "translate-x-[2px]",
                                )}
                              />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
          </div>
        );
      })}

      <div className="border-t border-line pt-2.5 text-[11.5px] text-fg-subtle">
        {isZh
          ? "优先级：手动指定 > 此处角色默认 > 父会话模型 > Pi 全局默认"
          : "Priority: explicit > role default > parent session > Pi default"}
      </div>
    </div>
  );
}
