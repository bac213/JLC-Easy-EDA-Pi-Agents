"use client";

import { useEffect, useState } from "react";
import { FolderGit2, Loader2 } from "lucide-react";
import { pinion } from "@/lib/client";
import type { AgentRole } from "@/lib/control/types";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";

const ROLE_OPTIONS: Array<{ id: AgentRole; zh: string; en: string; hintZh: string; hintEn: string }> = [
  { id: "orchestrator", zh: "编排", en: "Orchestrator", hintZh: "需求拆解 · plan.yaml", hintEn: "Planning · plan.yaml" },
  { id: "selection", zh: "选型", en: "Selection", hintZh: "搜料 · PDF 手册 · circuit.yaml", hintEn: "Parts · PDF · circuit.yaml" },
  { id: "script", zh: "脚本", en: "Script", hintZh: "按图画原理图 · 回读自检", hintEn: "Schematic draw · verify" },
  { id: "audit", zh: "审计", en: "Audit", hintZh: "出页归位 · 版面重排 · 栅格 · 全图复核", hintEn: "Homing · Reflow · Grid · Full Audit" },
  { id: "general", zh: "通用", en: "General", hintZh: "自由对话", hintEn: "Freeform" },
];

export function NewSessionModal({
  defaultCwd,
  initialCwd,
  parentSessionId,
  parentName,
  suggestions = [],
  onClose,
  onCreated,
}: {
  defaultCwd: string;
  initialCwd?: string;
  parentSessionId?: string;
  parentName?: string;
  suggestions?: string[];
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const [name, setName] = useState("");
  const [agentRole, setAgentRole] = useState<AgentRole>(
    parentSessionId ? "selection" : "orchestrator",
  );
  const [cwd, setCwd] = useState(initialCwd || defaultCwd);
  const [touchedCwd, setTouchedCwd] = useState(false);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [roleDefaults, setRoleDefaults] = useState<
    Partial<Record<AgentRole, { provider: string; modelId: string; thinkingLevel?: string }>>
  >({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/settings/agent-models", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data?.roleModels) {
          setRoleDefaults(data.roleModels);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // defaultCwd loads async (health check); fill it in unless the user
  // already typed something or a project pre-selected the folder.
  useEffect(() => {
    if (!touchedCwd && !initialCwd && defaultCwd && !cwd) setCwd(defaultCwd);
  }, [defaultCwd, touchedCwd, initialCwd, cwd]);

  const create = async () => {
    if (!cwd.trim()) {
      setError(t("newModal.cwdRequired"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const session = await pinion.sessions.create({
        name: name.trim() || undefined,
        cwd: cwd.trim(),
        parentSessionId: parentSessionId || null,
        agentRole,
        provider: provider.trim() || undefined,
        model: model.trim() || undefined,
      });
      setSaving(false);
      onCreated(session.id);
    } catch (err) {
      setSaving(false);
      setError(err instanceof Error ? err.message : t("newModal.createFailed"));
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay/70 p-4 backdrop-blur-sm" onClick={onClose}>
      <div
        className="fade-up w-full max-w-md overflow-hidden rounded-2xl border border-line-strong bg-panel shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-b border-line px-5 py-4">
          <h3 className="text-[14px] font-semibold">
            {parentSessionId ? t("sidebar.subSessionTitle") : t("newModal.title")}
          </h3>
          <p className="mt-0.5 text-[12px] text-fg-subtle">
            {parentSessionId && parentName ? (
              t("sidebar.subSessionDesc", { parent: parentName })
            ) : (
              <>
                {t("newModal.descPrefix")} <span className="font-mono">pi --mode rpc</span>{" "}
                {t("newModal.descSuffix")}
              </>
            )}
          </p>
        </div>
        <div className="space-y-3 px-5 py-4">
          <div>
            <span className="mb-1.5 block text-[11.5px] font-medium text-fg-muted">
              {isZh ? "Agent 角色" : "Agent Role"}
            </span>
            <div className="grid grid-cols-2 gap-1.5">
              {ROLE_OPTIONS.map((opt) => {
                const selected = agentRole === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setAgentRole(opt.id)}
                    className={cn(
                      "rounded-xl border px-2.5 py-2 text-left transition",
                      selected
                        ? "border-primary bg-primary/10 text-fg"
                        : "border-line-strong bg-app text-fg-secondary hover:bg-raised/60",
                    )}
                  >
                    <div className="text-[12px] font-semibold">
                      {isZh ? opt.zh : opt.en}
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-fg-subtle">
                      {isZh ? opt.hintZh : opt.hintEn}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
          <label className="block">
            <span className="mb-1 block text-[11.5px] font-medium text-fg-muted">{t("newModal.name")}</span>
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("newModal.namePlaceholder")}
              className="w-full rounded-xl border border-line-strong bg-app px-3 py-2 text-[13px] focus:border-line-focus focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="mb-1 flex items-center gap-1 text-[11.5px] font-medium text-fg-muted">
              <FolderGit2 size={11} /> {t("newModal.cwd")}
            </span>
            <input
              value={cwd}
              onChange={(e) => {
                setCwd(e.target.value);
                setTouchedCwd(true);
              }}
              list="pinion-project-folders"
              placeholder={t("newModal.cwdPlaceholder")}
              className="w-full rounded-xl border border-line-strong bg-app px-3 py-2 font-mono text-[12px] focus:border-line-focus focus:outline-none"
            />
            {suggestions.length > 0 && (
              <datalist id="pinion-project-folders">
                {suggestions.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            )}
          </label>
          <div className="space-y-1.5">
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="mb-1 block text-[11.5px] font-medium text-fg-muted">{t("newModal.provider")}</span>
                <input
                  value={provider}
                  onChange={(e) => setProvider(e.target.value)}
                  placeholder={roleDefaults[agentRole]?.provider || "deepseek / minimax"}
                  className="w-full rounded-xl border border-line-strong bg-app px-3 py-2 font-mono text-[12px] focus:border-line-focus focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11.5px] font-medium text-fg-muted">{t("newModal.model")}</span>
                <input
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={roleDefaults[agentRole]?.modelId || (isZh ? "留空用角色默认" : "Role default")}
                  className="w-full rounded-xl border border-line-strong bg-app px-3 py-2 font-mono text-[12px] focus:border-line-focus focus:outline-none"
                />
              </label>
            </div>
            {roleDefaults[agentRole]?.modelId && !model.trim() && (
              <div className="text-[11px] text-fg-subtle">
                {isZh ? "将使用设置中的角色默认模型：" : "Using configured role default: "}
                <span className="font-mono text-fg-secondary">
                  {roleDefaults[agentRole]?.provider
                    ? `${roleDefaults[agentRole]?.provider} / `
                    : ""}
                  {roleDefaults[agentRole]?.modelId}
                  {roleDefaults[agentRole]?.thinkingLevel
                    ? ` (${roleDefaults[agentRole]?.thinkingLevel})`
                    : ""}
                </span>
              </div>
            )}
          </div>
          {error && (
            <p className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger-soft">
              {error}
            </p>
          )}
          <div className="flex gap-2 pt-1">
            <button
              onClick={() => void create()}
              disabled={saving}
              className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2.5 text-[13px] font-medium text-primary-fg hover:bg-primary-hover disabled:opacity-60"
            >
              {saving && <Loader2 size={14} className="animate-spin" />}
              {t("action.startSession")}
            </button>
            <button
              onClick={onClose}
              className="rounded-xl border border-line-strong px-4 py-2.5 text-[13px] text-fg-secondary hover:bg-raised"
            >
              {t("action.cancel")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
