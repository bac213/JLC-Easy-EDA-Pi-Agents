"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, RefreshCw, RotateCcw } from "lucide-react";
import type { AgentRole, PiModel } from "@/lib/control/types";
import { cn } from "@/lib/utils";
import { THINKING_LEVELS, thinkingLabel } from "@/lib/thinking";
import { ModelPicker } from "./ModelPicker";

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
}

const ROLE_META: ReadonlyArray<{
  id: AgentRole;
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
    zh: "脚本子会话",
    en: "Script",
    badgeCls: "bg-success/15 text-success border-success/30",
    descZh: "严格按 circuit.yaml 调 EDA 写接口摆器件、连线、贴网络标签并回读 DRC（推荐将思考等级设为「低 (low)」，避免布局陷入长思考自旋、加快分步迭代）",
    descEn: "Places parts, wires nets & runs DRC strictly from circuit.yaml (recommended thinking level: Low to avoid layout overthinking loops)",
    fallbackHintZh: "模型留空则继承父会话；可单独把思考等级设为「低 (low)」",
    fallbackHintEn: "Blank model inherits parent; you can set Thinking to Low independently",
  },
  {
    id: "audit",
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
    zh: "通用会话",
    en: "General",
    badgeCls: "bg-raised text-fg-muted border-line-strong",
    descZh: "无角色限制的自由问答与辅助调试会话",
    descEn: "Unrestricted freeform chat & debugging session",
    fallbackHintZh: "留空则使用 Pi 全局默认模型",
    fallbackHintEn: "Blank uses Pi global default",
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

interface AgentModelsPayload {
  roleModels?: RoleModelsMap;
  availableModels?: AvailableModelOption[];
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
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const pickerModels = useMemo<PiModel[]>(
    () =>
      availableModels.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        reasoning: m.reasoning,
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
        body: JSON.stringify({ roleModels }),
      });
      if (res.ok) {
        const json = (await res.json()) as { data?: { roleModels?: RoleModelsMap } };
        setRoleModels(json.data?.roleModels ?? {});
        onFeedback(isZh ? "已保存 Agent 默认模型配置" : "Agent default models saved");
      } else {
        onFeedback(isZh ? "保存失败" : "Save failed");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 pt-1">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[14px] font-semibold text-fg">
            {isZh ? "Agent 角色默认模型" : "Agent Role Default Models"}
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-fg-subtle">
            {isZh
              ? "为编排、选型、脚本、审计与通用角色分别指定默认模型与思考等级。新建会话或主会话派发子会话时会自动按此配置启动。"
              : "Assign default models and thinking levels per agent role. Applied automatically on new sessions and dispatched subsessions."}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="flex shrink-0 items-center gap-1.5 rounded-lg border border-line-strong px-2.5 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
        >
          <RefreshCw size={12} className={cn(loading && "animate-spin")} />
          {isZh ? "刷新模型列表" : "Refresh"}
        </button>
      </div>

      <div className="space-y-2.5">
        {ROLE_META.map((role) => {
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
            ? { id: matchedPreset.id, name: matchedPreset.name, provider: matchedPreset.provider }
            : curModelId
              ? {
                  id: curModelId,
                  name: `${curProvider ? `${curProvider} / ` : ""}${curModelId}`,
                  provider: curProvider,
                }
              : null;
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
                    onPick={(m) =>
                      updateRole(role.id, { provider: m.provider ?? "", modelId: m.id })
                    }
                  />
                </div>

                {/* Thinking level */}
                <div className="sm:col-span-5">
                  <select
                    value={curThinking}
                    onChange={(e) =>
                      updateRole(role.id, { thinkingLevel: e.target.value || undefined })
                    }
                    className="w-full rounded-xl border border-line-strong bg-panel px-2.5 py-1.5 text-[12px] text-fg focus:border-line-focus focus:outline-none"
                  >
                    {THINKING_OPTIONS.map((opt) => (
                      <option key={opt.value || "default"} value={opt.value}>
                        {isZh ? opt.zh : opt.en}
                      </option>
                    ))}
                  </select>
                </div>

              </div>

              <div className="mt-1.5 text-[10.5px] text-fg-faint">
                {isZh ? role.fallbackHintZh : role.fallbackHintEn}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between border-t border-line pt-3">
        <span className="text-[11.5px] text-fg-subtle">
          {isZh
            ? "优先级：手动指定 > 此处角色默认 > 父会话模型 > Pi 全局默认"
            : "Priority: explicit > role default > parent session > Pi default"}
        </span>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-55"
        >
          <Check size={14} />
          {saving
            ? isZh
              ? "保存中…"
              : "Saving…"
            : isZh
              ? "保存角色模型配置"
              : "Save Agent Models"}
        </button>
      </div>
    </div>
  );
}
