"use client";

import { useEffect, useState } from "react";
import { Check, ChevronDown, CircuitBoard, FileCode2, FolderGit2, Loader2 } from "lucide-react";
import { pinion } from "@/lib/client";
import type { AgentRole, DesignDomain, SessionRole } from "@/lib/control/types";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";

interface RoleOption {
  id: SessionRole;
  modelRole: AgentRole;
  zh: string;
  en: string;
  hintZh: string;
  hintEn: string;
}

const SCH_ROLE_OPTIONS: RoleOption[] = [
  { id: "orchestrator", modelRole: "orchestrator", zh: "编排", en: "Orchestrator", hintZh: "SCH 阶段总编排主脑 · plan.yaml · 选型/画图/终审交棒 PCB", hintEn: "SCH orchestrator · plan.yaml · handoff to PCB" },
  { id: "selection", modelRole: "selection", zh: "选型", en: "Selection", hintZh: "搜料 · PDF 手册 · MNA 电气校验 · circuit.yaml", hintEn: "Parts · PDF · MNA verify · circuit.yaml" },
  { id: "library", modelRole: "library", zh: "建库 (S2.5)", en: "Library (S2.5)", hintZh: "缺库器件建符号/封装入工程库 · 三级降级 · 4道硬校验", hintEn: "Build missing symbols/footprints into Project Lib · 4 hard gates" },
  { id: "script", modelRole: "script", zh: "脚本", en: "Script", hintZh: "按图画原理图 · Draft 先验 · 回读自检", hintEn: "Schematic draw · Draft prior · verify" },
  { id: "audit", modelRole: "audit", zh: "终审与交接 (S4)", en: "Audit & Handoff (S4)", hintZh: "原理图终审 + PCB 交接建档二合一（audit-report + pcb-brief）", hintEn: "Unified S4 SCH audit + pcb-brief.yaml handoff" },
  { id: "general", modelRole: "general", zh: "通用", en: "General", hintZh: "自由对话", hintEn: "Freeform" },
];

const PCB_ROLE_OPTIONS: RoleOption[] = [
  { id: "pcb_floorplan", modelRole: "pcb_floorplan", zh: "PCB 编排", en: "PCB Orchestrator", hintZh: "PCB 总编排主脑 · 板框与宏观拼板 · 实板电气布线/铺铜/微调 · 调度终审与 P5 丝印", hintEn: "PCB orchestrator · outline & macro pack · electrical routing/pour/micro-ops · dispatch review & P5 silkscreen" },
  { id: "audit", modelRole: "audit", zh: "SCH 终审与 PCB 交接 (S4)", en: "SCH Signoff & PCB Handoff (S4)", hintZh: "Stage 1 · 审图 + 100% 器件归属 + pcb-brief.yaml 二合一", hintEn: "Stage 1 · Unified S4 audit & pcb-brief.yaml handoff" },
  { id: "pcb_layout", modelRole: "pcb_layout", zh: "PCB 局部布局", en: "PCB Layout", hintZh: "Block-First 纯局部沙箱成块（ModuleBlock）· 零写实板", hintEn: "Block-First pure local sandbox ModuleBlock · zero live board writes" },
  { id: "pcb_review", modelRole: "pcb_review", zh: "PCB 终审签收", en: "PCB Signoff Review", hintZh: "纯终审与唯一落盘闸门 · 官方 DRC / DFM / 后仿真与导出 · 严禁微操", hintEn: "Pure signoff & sole landing gate · official DRC / DFM / post-sim & export · zero micro-ops" },
  { id: "pcb_silkscreen", modelRole: "pcb_silkscreen", zh: "PCB 丝印与板面美工 (P5)", en: "PCB Silkscreen & Artwork (P5)", hintZh: "P5 按需板面美工 · 铜皮绝对只读 · 位号避焊盘 / 极性标注 / SVG 图案与丝印 DFM", hintEn: "On-demand P5 silkscreen & SVG artwork · copper-immutable · refdes/markings & silk DFM" },
  { id: "general", modelRole: "general", zh: "PCB 通用", en: "PCB General", hintZh: "自由问答与板级调试", hintEn: "Freeform board Q&A" },
];

function defaultRoleFor(domain: DesignDomain, isSub: boolean): SessionRole {
  if (domain === "pcb") return isSub ? "pcb_layout" : "pcb_floorplan";
  return isSub ? "selection" : "orchestrator";
}

/**
 * New-session dialog. The workspace decides the working directory and the
 * model comes from the role's configured default, so the user only picks the
 * design domain (SCH / PCB), the role, and the name.
 */
export function NewSessionModal({
  defaultCwd,
  initialCwd,
  initialDomain,
  initialRole,
  parentSessionId,
  parentName,
  parentDomain,
  workspaceName,
  onClose,
  onCreated,
}: {
  defaultCwd: string;
  initialCwd?: string;
  initialDomain?: DesignDomain;
  initialRole?: SessionRole;
  parentSessionId?: string;
  parentName?: string;
  parentDomain?: DesignDomain;
  /** Workspace this session runs in; the session inherits its name. */
  workspaceName?: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const domainLocked = Boolean(parentSessionId && parentDomain);
  const startDomain: DesignDomain = parentDomain ?? initialDomain ?? "sch";
  const [domain, setDomain] = useState<DesignDomain>(startDomain);
  const [agentRole, setAgentRole] = useState<SessionRole>(() =>
    initialRole ?? defaultRoleFor(startDomain, Boolean(parentSessionId)),
  );
  const [roleOpen, setRoleOpen] = useState(false);
  /** null = still the generated default; a string = what the user typed. */
  const [nameOverride, setNameOverride] = useState<string | null>(null);
  const [cwd, setCwd] = useState(initialCwd || defaultCwd);
  const [roleDefaults, setRoleDefaults] = useState<
    Partial<Record<AgentRole, { provider: string; modelId: string; thinkingLevel?: string }>>
  >({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/settings/agent-models", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((json: unknown) => {
        // `{ ok, data }` envelope, like every other API route.
        const data = (
          json as {
            data?: {
              roleModels?: Partial<
                Record<AgentRole, { provider: string; modelId: string; thinkingLevel?: string }>
              >;
            };
          } | null
        )?.data;
        if (active && data?.roleModels) {
          setRoleDefaults(data.roleModels);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // defaultCwd loads async (health check).
  useEffect(() => {
    if (!initialCwd && defaultCwd && !cwd) setCwd(defaultCwd);
  }, [defaultCwd, initialCwd, cwd]);

  const roleOptions = domain === "pcb" ? PCB_ROLE_OPTIONS : SCH_ROLE_OPTIONS;
  const currentRole = roleOptions.find((o) => o.id === agentRole) ?? roleOptions[0];
  const roleDefault = roleDefaults[currentRole.modelRole];

  const switchDomain = (next: DesignDomain) => {
    if (domainLocked || next === domain) return;
    setDomain(next);
    setAgentRole(defaultRoleFor(next, Boolean(parentSessionId)));
    setRoleOpen(false);
  };

  // Default name reads "编排-STM32温湿度显示" and keeps following the role
  // until the user types, after which their text wins.
  const roleLabel = isZh ? currentRole.zh : currentRole.en;
  const defaultName = workspaceName?.trim() ? `${roleLabel}-${workspaceName.trim()}` : roleLabel;
  const name = nameOverride ?? defaultName;

  const create = async () => {
    if (!cwd.trim()) {
      setError(t("newModal.cwdRequired"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const session = await pinion.sessions.create({
        name: name.trim() || defaultName || undefined,
        cwd: cwd.trim(),
        parentSessionId: parentSessionId || null,
        designDomain: domain,
        agentRole: currentRole.id,
      });
      setSaving(false);
      onCreated(session.id);
    } catch (err) {
      setSaving(false);
      setError(err instanceof Error ? err.message : t("newModal.createFailed"));
    }
  };

  return (
    <div className="modal-scrim-in glass-scrim fixed inset-0 z-[60] flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="modal-glass-in glass-modal w-full max-w-md overflow-hidden rounded-2xl border"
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
          {/* Design domain switcher: SCH vs PCB */}
          <div>
            <span className="mb-1.5 block text-[11.5px] font-medium text-fg-muted">
              {t("newModal.domain")}
            </span>
            {domainLocked ? (
              <div className="flex items-center gap-2 rounded-xl border border-line bg-app/70 px-3 py-2 text-[12px] text-fg-secondary">
                {domain === "pcb" ? (
                  <CircuitBoard size={13} className="shrink-0 text-success" />
                ) : (
                  <FileCode2 size={13} className="shrink-0 text-info" />
                )}
                <span>
                  {t("newModal.domainLocked", {
                    domain: domain === "pcb" ? t("newModal.domainPcb") : t("newModal.domainSch"),
                  })}
                </span>
              </div>
            ) : (
              <div
                role="group"
                aria-label={t("newModal.domain")}
                data-testid="domain-switcher"
                className="grid grid-cols-2 gap-1.5 rounded-xl border border-line bg-app p-1"
              >
                <button
                  type="button"
                  aria-pressed={domain === "sch"}
                  onClick={() => switchDomain("sch")}
                  className={cn(
                    "btn-press flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition",
                    domain === "sch"
                      ? "border border-info/35 bg-info/12 text-info shadow-[0_1px_2px_var(--pinion-shadow-color)]"
                      : "border border-transparent text-fg-muted hover:bg-raised/60 hover:text-fg",
                  )}
                >
                  <FileCode2 size={13} />
                  <span>{t("newModal.domainSch")}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={domain === "pcb"}
                  onClick={() => switchDomain("pcb")}
                  className={cn(
                    "btn-press flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition",
                    domain === "pcb"
                      ? "border border-success/35 bg-success/12 text-success shadow-[0_1px_2px_var(--pinion-shadow-color)]"
                      : "border border-transparent text-fg-muted hover:bg-raised/60 hover:text-fg",
                  )}
                >
                  <CircuitBoard size={13} />
                  <span>{t("newModal.domainPcb")}</span>
                </button>
              </div>
            )}
          </div>

          {/* Role: a collapsed picker, filtered to the active domain. */}
          <div>
            <span className="mb-1.5 block text-[11.5px] font-medium text-fg-muted">
              {t("newModal.role")}
            </span>
            <button
              type="button"
              aria-expanded={roleOpen}
              onClick={() => setRoleOpen((v) => !v)}
              className="flex w-full items-center gap-2 rounded-xl border border-line-strong bg-app px-3 py-2 text-left transition hover:border-line-focus"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-fg">
                  {isZh ? currentRole.zh : currentRole.en}
                </span>
                <span className="block truncate text-[10.5px] text-fg-subtle">
                  {isZh ? currentRole.hintZh : currentRole.hintEn}
                </span>
              </span>
              <ChevronDown
                size={14}
                className={cn(
                  "shrink-0 text-fg-subtle transition",
                  roleOpen && "rotate-180",
                )}
              />
            </button>
            {roleOpen && (
              <div className="mt-1.5 overflow-hidden rounded-xl border border-line-strong bg-app">
                {roleOptions.map((opt) => {
                  const selected = opt.id === currentRole.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setAgentRole(opt.id);
                        setRoleOpen(false);
                      }}
                      className={cn(
                        "flex w-full items-center gap-2 border-b border-line/60 px-3 py-2 text-left transition last:border-b-0",
                        selected ? "bg-raised" : "hover:bg-raised/60",
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-[12.5px] font-medium text-fg">
                          {isZh ? opt.zh : opt.en}
                        </span>
                        <span className="block truncate text-[10.5px] text-fg-subtle">
                          {isZh ? opt.hintZh : opt.hintEn}
                        </span>
                      </span>
                      {selected && <Check size={13} className="shrink-0 text-success" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {domain === "pcb" && (
            <p className="rounded-xl border border-success/25 bg-success/[0.07] px-3 py-2 text-[11px] leading-relaxed text-fg-secondary">
              {t("newModal.pcbDomainNote")}
            </p>
          )}

          {/* Name: prefilled from role + workspace, free to edit. */}
          <div>
            <label
              htmlFor="new-session-name"
              className="mb-1.5 block text-[11.5px] font-medium text-fg-muted"
            >
              {t("newModal.name")}
            </label>
            <input
              id="new-session-name"
              value={name}
              onChange={(e) => setNameOverride(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void create();
                }
              }}
              placeholder={t("newModal.namePlaceholder")}
              className="w-full rounded-xl border border-line-strong bg-app px-3 py-2 text-[13px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
            />
            <p className="mt-1 text-[10.5px] text-fg-faint">{t("newModal.nameHint")}</p>
          </div>

          {/* The one fact the workspace decides — shown, not editable. */}
          <dl className="overflow-hidden rounded-xl border border-line bg-app/60 text-[12px]">
            <div className="flex items-baseline gap-3 px-3 py-2">
              <dt className="flex w-16 shrink-0 items-center gap-1 text-[11.5px] text-fg-muted">
                <FolderGit2 size={11} /> {t("newModal.cwdShort")}
              </dt>
              <dd className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-secondary">
                {cwd || "—"}
              </dd>
            </div>
          </dl>

          {roleDefault?.modelId && (
            <p className="text-[11px] text-fg-subtle">
              {isZh ? "将使用设置中的角色默认模型：" : "Using configured role default: "}
              <span className="font-mono text-fg-secondary">
                {roleDefault.provider ? `${roleDefault.provider} / ` : ""}
                {roleDefault.modelId}
                {roleDefault.thinkingLevel ? ` (${roleDefault.thinkingLevel})` : ""}
              </span>
            </p>
          )}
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
