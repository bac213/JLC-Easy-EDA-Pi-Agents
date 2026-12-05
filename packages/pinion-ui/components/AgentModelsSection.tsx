"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, RefreshCw, RotateCcw } from "lucide-react";
import type { AgentRole } from "@/lib/control/types";
import { cn } from "@/lib/utils";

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
    badgeCls: "bg-indigo-500/15 text-indigo-400 border-indigo-500/30",
    descZh: "全局架构拆解、读原理图审查、维护 plan.yaml 与派发验收子会话",
    descEn: "Architecture planning, schematic review, plan.yaml & subsession dispatch",
    fallbackHintZh: "留空则使用 Pi 全局默认模型",
    fallbackHintEn: "Blank uses Pi global default",
  },
  {
    id: "selection",
    zh: "选型子会话",
    en: "Selection",
    badgeCls: "bg-amber-500/15 text-amber-400 border-amber-500/30",
    descZh: "联网调研、立创搜料、精读 PDF 手册（含看图核验引脚）并交付 circuit.yaml",
    descEn: "Web research, LCSC parts lookup, PDF datasheet review & circuit.yaml",
    fallbackHintZh: "留空则自动继承父会话模型（无父会话时用 Pi 默认）",
    fallbackHintEn: "Blank inherits parent session model",
  },
  {
    id: "script",
    zh: "脚本子会话",
    en: "Script",
    badgeCls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
    descZh: "严格按 circuit.yaml 调 EDA 写接口摆器件、连线、贴网络标签并回读 DRC",
    descEn: "Places parts, wires nets & runs DRC strictly from circuit.yaml",
    fallbackHintZh: "留空则自动继承父会话模型（无父会话时用 Pi 默认）",
    fallbackHintEn: "Blank inherits parent session model",
  },
  {
    id: "audit",
    zh: "审图审计会话",
    en: "Audit",
    badgeCls: "bg-sky-500/15 text-sky-400 border-sky-500/30",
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
  { value: "off", zh: "关闭 (off)", en: "Off" },
  { value: "minimal", zh: "极简 (minimal)", en: "Minimal" },
  { value: "low", zh: "低 (low)", en: "Low" },
  { value: "medium", zh: "中 (medium)", en: "Medium" },
  { value: "high", zh: "高 (high)", en: "High" },
  { value: "xhigh", zh: "极高 (xhigh)", en: "Extra High" },
];

function modelKey(provider: string, id: string): string {
  return `${provider}::${id}`;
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

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/settings/agent-models", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as {
          roleModels?: RoleModelsMap;
          availableModels?: AvailableModelOption[];
        };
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
        const data = (await res.json()) as { roleModels?: RoleModelsMap };
        setRoleModels(data.roleModels ?? {});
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
              ? "为编排、选型、脚本与通用角色分别指定默认模型与思考等级。新建会话或主会话派发子会话时会自动按此配置启动。"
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
          const selectVal = matchedPreset ? modelKey(matchedPreset.provider, matchedPreset.id) : "";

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
                {/* Quick preset picker from configured models */}
                <div className="sm:col-span-7">
                  <select
                    value={selectVal}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (!val) {
                        updateRole(role.id, { provider: "", modelId: "" });
                        return;
                      }
                      const idx = val.indexOf("::");
                      if (idx > 0) {
                        updateRole(role.id, {
                          provider: val.slice(0, idx),
                          modelId: val.slice(idx + 2),
                        });
                      }
                    }}
                    className="w-full rounded-xl border border-line-strong bg-panel px-2.5 py-1.5 text-[12px] text-fg focus:border-line-focus focus:outline-none"
                  >
                    <option value="">
                      {curModelId
                        ? isZh
                          ? `自定义：${curProvider ? `${curProvider} / ` : ""}${curModelId}`
                          : `Custom: ${curProvider ? `${curProvider} / ` : ""}${curModelId}`
                        : isZh
                          ? `— 遵循默认（${role.id === "selection" || role.id === "script" || role.id === "audit" ? "继承父会话" : "Pi 全局"}）—`
                          : "— Inherit / Default —"}
                    </option>
                    {availableModels.map((m) => (
                      <option key={modelKey(m.provider, m.id)} value={modelKey(m.provider, m.id)}>
                        {m.provider} / {m.name || m.id}
                        {m.reasoning ? " (reasoning)" : ""}
                      </option>
                    ))}
                  </select>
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

                {/* Manual override inputs (for custom provider / model id) */}
                <div className="sm:col-span-5">
                  <input
                    value={curProvider}
                    onChange={(e) => updateRole(role.id, { provider: e.target.value })}
                    placeholder={isZh ? "Provider（可选，如 deepseek）" : "Provider (optional)"}
                    className="w-full rounded-lg border border-line bg-panel/70 px-2.5 py-1 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
                  />
                </div>
                <div className="sm:col-span-7">
                  <input
                    value={curModelId}
                    onChange={(e) => updateRole(role.id, { modelId: e.target.value })}
                    placeholder={isZh ? "Model ID（留空则按默认规则）" : "Model ID (blank = default)"}
                    className="w-full rounded-lg border border-line bg-panel/70 px-2.5 py-1 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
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
