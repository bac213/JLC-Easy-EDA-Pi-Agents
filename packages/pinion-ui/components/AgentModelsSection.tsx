"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CircuitBoard, FileCode2, RotateCcw } from "lucide-react";
import type { AgentRole, DesignDomain, PiModel } from "@/lib/control/types";
import { cn } from "@/lib/utils";
import { THINKING_LEVELS, thinkingLabel } from "@/lib/thinking";
import { ConfigPresetsBar, type ConfigPresetItem } from "./ConfigPresetsBar";
import { ModelPicker } from "./ModelPicker";
import { SelectDropdown } from "./SelectDropdown";

interface RoleModelPref {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
}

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
    zh: "编排主会话",
    en: "Orchestrator",
    badgeCls: "bg-accent/15 text-accent border-accent/30",
    descZh: "全局架构拆解、读原理图审查、维护 plan.yaml 与派发验收子会话",
    descEn: "Architecture planning, schematic review, plan.yaml & subsession dispatch",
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
    zh: "审图审计会话",
    en: "Audit",
    badgeCls: "bg-info/15 text-info border-info/30",
    descZh: "图页完工整理与全工程审计（出页归位、刚体版面重排、栅格对齐、DRC 与蓝图全图复核；推荐配支持看图的强推理模型）",
    descEn: "Page polish & full-project audit (homing, reflow, grid snap, DRC & blueprint verification; vision model recommended)",
    fallbackHintZh: "留空则自动继承父会话模型（无父会话时用 Pi 默认）",
    fallbackHintEn: "Blank inherits parent session model",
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
    id: "pcb_handoff",
    domain: "pcb",
    zh: "PCB 交接建档",
    en: "PCB Handoff",
    badgeCls: "bg-info/15 text-info border-info/30",
    descZh: "Stage 1 · 拉起既有原理图契约或扫描手绘原理图，生成信号属性与 IC↔退耦/外围归属契约（pcb-brief.yaml）",
    descEn: "Stage 1 · Lifts existing contracts or scans hand-drawn schematics into pcb-brief.yaml (signal classes & IC decoupling ownership)",
    fallbackHintZh: "独立 PCB 角色配置，绝不回退原理图脚本模型",
    fallbackHintEn: "Dedicated PCB role; never falls back to SCH script",
  },
  {
    id: "pcb_floorplan",
    domain: "pcb",
    zh: "PCB 整板规划",
    en: "PCB Floorplan",
    badgeCls: "bg-accent/15 text-accent border-accent/30",
    descZh: "Stage 2 & 4 · 规划电源树/模块拓扑与主件宏观位置防大交叉；并在局部布局后接收压缩摘要连通跨模组干线",
    descEn: "Stage 2 & 4 · Board power-tree & macro floorplan, then routes inter-module trunks from compressed local digests",
    fallbackHintZh: "独立 PCB 角色配置，推荐强推理模型以统筹全局拓扑",
    fallbackHintEn: "Dedicated PCB role; reasoning model recommended for board topology",
  },
  {
    id: "pcb_layout",
    domain: "pcb",
    zh: "PCB 局部布局",
    en: "PCB Layout",
    badgeCls: "bg-success/15 text-success border-success/30",
    descZh: "Stage 3 · 驱动工作台「Agent 试排」与局部布局/补线精修；理清局部信号权重并识别否决脚本启发式降质（推荐支持视觉的模型）",
    descEn: "Stage 3 · Powers PCB workbench trial & local layout/routing; prioritizes critical signals and rejects heuristic degradation (vision recommended)",
    fallbackHintZh: "工作台「Agent 试排」严格使用此模型，绝不回退原理图脚本角色",
    fallbackHintEn: "Workbench Agent Trial strictly uses this model (zero fallback to SCH script)",
  },
  {
    id: "pcb_review",
    domain: "pcb",
    zh: "PCB 终审调优",
    en: "PCB Review",
    badgeCls: "bg-warning/15 text-warning border-warning/30",
    descZh: "Stage 5 · 全板 DRC/DFM、跨 SCH/PCB 一致性核验、回流/干扰/丝印排查与整体调优签收（推荐支持视觉的强推理模型）",
    descEn: "Stage 5 · Final DRC/DFM, cross-SCH/PCB checks, return-path/silkscreen audit & global tuning (vision + reasoning recommended)",
    fallbackHintZh: "独立 PCB 角色配置，留空时仅使用 PCB 域默认/Pi 全局默认",
    fallbackHintEn: "Dedicated PCB role; never falls back to SCH script",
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
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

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
        provider: patch.provider !== undefined ? patch.provider : cur.provider,
        modelId: patch.modelId !== undefined ? patch.modelId : cur.modelId,
        thinkingLevel:
          patch.thinkingLevel !== undefined ? patch.thinkingLevel : cur.thinkingLevel,
      };
      return { ...prev, [role]: next };
    });
  };

  const clearRole = (role: AgentRole) => {
    setRoleModels((prev) => {
      const next = { ...prev };
      delete next[role];
      return next;
    });
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch("/api/settings/agent-models", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roleModels, activePresetId }),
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
      body: JSON.stringify({ action: "save_preset", name, roleModels }),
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
            ? "按 SCH（原理图）与 PCB（印制板）两大工程域独立指定角色默认模型与思考等级；PCB 角色完全独立，绝不回退原理图脚本模型。"
            : "Assign independent default models and thinking levels for SCH and PCB agent roles; PCB roles never fall back to SCH script."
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
                    ? "印制板设计角色（5 阶段独立配置 · 不回退脚本角色）"
                    : "PCB Design Roles (5-stage independent config · no script fallback)"
                  : isZh
                    ? "原理图设计角色"
                    : "Schematic Design Roles"}
              </span>
            </div>
            {domainRoles.map((role) => {
          const pref = roleModels[role.id];
          const curProvider = pref?.provider ?? "";
          const curModelId = pref?.modelId ?? "";
          const curThinking = pref?.thinkingLevel ?? "";
          const matchedPreset = availableModels.find(
            (m) => m.provider === curProvider && m.id === curModelId,
          );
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
                {(curProvider || curModelId || curThinking) && (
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
                <div className="sm:col-span-7">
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
                <div className="sm:col-span-5">
                  <SelectDropdown
                    value={curThinking}
                    onChange={(v) =>
                      updateRole(role.id, { thinkingLevel: v || undefined })
                    }
                    options={effectiveThinkingOptions.map((opt) => ({
                      value: opt.value,
                      label: isZh ? opt.zh : opt.en,
                    }))}
                    buttonClassName="text-[12px]"
                  />
                </div>

              </div>

              <div className="mt-1.5 text-[10.5px] text-fg-faint">
                {isZh ? role.fallbackHintZh : role.fallbackHintEn}
              </div>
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
