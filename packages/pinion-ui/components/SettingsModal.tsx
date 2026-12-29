"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  BarChart3,
  Bot,
  Check,
  ChevronRight,
  Cpu,
  Database,
  ExternalLink,
  FolderOpen,
  Globe,
  KeyRound,
  Layers,
  RefreshCw,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import { LOCALE_OPTIONS, type Locale } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { AgentModelsSection } from "./AgentModelsSection";
import { AfkSettingsSection } from "./AfkSettingsSection";
import { AppearanceSettingsSection } from "./AppearanceSettingsSection";
import { AttentionSettingsSection } from "./AttentionSettingsSection";
import { useI18n } from "./I18nProvider";
import { useTheme } from "./ThemeProvider";
import { SelectDropdown } from "./SelectDropdown";
import { ThemeSwatch } from "./ThemeMenu";
import { NeuralModelsSettingsSection } from "./NeuralModelsSettingsSection";
import { PartsMemorySettingsSection } from "./PartsMemorySettingsSection";
import { ProjectAuditSection } from "./ProjectAuditSection";
import { ToolsSettingsSection } from "./ToolsSettingsSection";

interface CredentialItem {
  provider: string;
  type: string;
  maskedKey: string | null;
  baseUrl?: string;
}

interface CustomProviderItem {
  id: string;
  baseUrl: string;
  api: string;
  hasApiKey: boolean;
  models: string[];
}

const BUILTIN_PROVIDERS: ReadonlyArray<{
  id: string;
  envVar: string;
}> = [
  { id: "amazon-bedrock", envVar: "AWS_BEARER_TOKEN_BEDROCK" },
  { id: "ant-ling", envVar: "ANT_LING_API_KEY" },
  { id: "anthropic", envVar: "ANTHROPIC_API_KEY" },
  { id: "azure", envVar: "AZURE_OPENAI_API_KEY" },
  { id: "baseten", envVar: "BASETEN_API_KEY" },
  { id: "cerebras", envVar: "CEREBRAS_API_KEY" },
  { id: "deepseek", envVar: "DEEPSEEK_API_KEY" },
  { id: "fireworks", envVar: "FIREWORKS_API_KEY" },
  { id: "github-copilot", envVar: "COPILOT_GITHUB_TOKEN" },
  { id: "google", envVar: "GEMINI_API_KEY" },
  { id: "google-vertex", envVar: "GOOGLE_CLOUD_API_KEY" },
  { id: "groq", envVar: "GROQ_API_KEY" },
  { id: "huggingface", envVar: "HF_TOKEN" },
  { id: "kimi-coding", envVar: "KIMI_API_KEY" },
  { id: "meta", envVar: "META_API_KEY" },
  { id: "minimax", envVar: "MINIMAX_API_KEY" },
  { id: "minimax-cn", envVar: "MINIMAX_CN_API_KEY" },
  { id: "mistral", envVar: "MISTRAL_API_KEY" },
  { id: "moonshot", envVar: "MOONSHOT_API_KEY" },
  { id: "nvidia", envVar: "NVIDIA_API_KEY" },
  { id: "openai", envVar: "OPENAI_API_KEY" },
  { id: "openai-codex", envVar: "OPENAI_API_KEY" },
  { id: "opencode", envVar: "OPENCODE_API_KEY" },
  { id: "opencode-go", envVar: "OPENCODE_API_KEY" },
  { id: "openrouter", envVar: "OPENROUTER_API_KEY" },
  { id: "qwen-token-plan", envVar: "QWEN_TOKEN_PLAN_TEAM_API_KEY" },
  { id: "qwen-token-plan-cn", envVar: "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY" },
  { id: "qwen-token-plan-individual", envVar: "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY" },
  { id: "qwen-token-plan-individual-cn", envVar: "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY" },
  { id: "radius", envVar: "RADIUS_API_KEY" },
  { id: "together", envVar: "TOGETHER_API_KEY" },
  { id: "vercel-ai-gateway", envVar: "AI_GATEWAY_API_KEY" },
  { id: "xai", envVar: "XAI_API_KEY" },
  { id: "xiaomi", envVar: "XIAOMI_API_KEY" },
  { id: "xiaomi-token-plan-ams", envVar: "XIAOMI_TOKEN_PLAN_AMS_API_KEY" },
  { id: "xiaomi-token-plan-cn", envVar: "XIAOMI_TOKEN_PLAN_CN_API_KEY" },
  { id: "xiaomi-token-plan-sgp", envVar: "XIAOMI_TOKEN_PLAN_SGP_API_KEY" },
  { id: "zai", envVar: "ZAI_API_KEY" },
  { id: "zai-coding-cn", envVar: "ZAI_CODING_CN_API_KEY" },
];

export type NavSection =
  | "general"
  | "appearance"
  | "models"
  | "agents"
  | "neural"
  | "tools"
  | "memory"
  | "audit"
  | "subscriptions";
type EditorMode = "builtin" | "catalog" | "custom";

interface CatalogProvider {
  id: string;
  name: string;
  api: string;
  piApi: string;
  env: string[];
  modelCount: number;
  sampleModels: string[];
}

interface UsageBlock {
  name: string;
  status: string;
  lines: string[];
  hint?: string;
  detail?: string;
}

export function SettingsModal({
  onClose,
  initialSection,
  onOpenPartsMemory,
}: {
  onClose: () => void;
  /** Jump straight to a tab (the parts library hands off to "memory"). */
  initialSection?: NavSection;
  onOpenPartsMemory?: () => void;
}) {
  const { locale, setLocale, t } = useI18n();
  const { theme, setTheme, themes } = useTheme();
  const isZh = locale === "zh-CN";

  const [section, setSection] = useState<NavSection>(initialSection ?? "models");
  const [editorMode, setEditorMode] = useState<EditorMode>("builtin");
  const [loading, setLoading] = useState(false);
  const [piHome, setPiHome] = useState("");
  const [credentials, setCredentials] = useState<CredentialItem[]>([]);
  const [customProviders, setCustomProviders] = useState<CustomProviderItem[]>([]);
  const [envPresent, setEnvPresent] = useState<Record<string, boolean>>({});
  const [feedback, setFeedback] = useState<string | null>(null);

  // Built-in provider editor state
  const [selectedProvider, setSelectedProvider] = useState("deepseek");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [proxyBaseUrl, setProxyBaseUrl] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Custom provider editor state
  const [customId, setCustomId] = useState("");
  const [customApi, setCustomApi] = useState("openai-completions");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customApiKey, setCustomApiKey] = useState("");
  const [customModels, setCustomModels] = useState("");

  // models.dev catalog state
  const [catalogProviders, setCatalogProviders] = useState<CatalogProvider[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogUpdatedAt, setCatalogUpdatedAt] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [selectedCatalogId, setSelectedCatalogId] = useState("minimax-cn-coding-plan");
  const [catalogApiKey, setCatalogApiKey] = useState("");
  const [catalogSaving, setCatalogSaving] = useState(false);

  // pi-usage-meters subscription usage state
  const [usageBlocks, setUsageBlocks] = useState<UsageBlock[]>([]);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageFetchedAt, setUsageFetchedAt] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const catalogAutoLoadedRef = useRef(false);
  const catalogReqSeqRef = useRef(0);
  const usageAutoLoadedRef = useRef(false);
  const usageReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/pi/auth", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as {
          piHome?: string;
          credentials?: CredentialItem[];
          customProviders?: CustomProviderItem[];
          envPresent?: Record<string, boolean>;
        };
        setPiHome(data.piHome ?? "");
        setCredentials(data.credentials ?? []);
        setCustomProviders(data.customProviders ?? []);
        setEnvPresent(data.envPresent ?? {});
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const loadCatalog = useCallback(async (refresh = false) => {
    const seq = ++catalogReqSeqRef.current;
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = await fetch(`/api/pi/catalog${refresh ? "?refresh=1" : ""}`, {
        cache: "no-store",
      });
      const data = (await res.json().catch(() => null)) as {
        providers?: CatalogProvider[];
        updatedAt?: string;
        error?: string;
      } | null;
      if (!mountedRef.current || seq !== catalogReqSeqRef.current) return;
      if (res.ok && data) {
        const list = data.providers ?? [];
        setCatalogProviders(list);
        setCatalogUpdatedAt(data.updatedAt ?? null);
        setSelectedCatalogId((prev) =>
          list.length > 0 && !list.some((p) => p.id === prev) ? list[0].id : prev,
        );
      } else {
        setCatalogError(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== catalogReqSeqRef.current) return;
      setCatalogError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === catalogReqSeqRef.current) {
        setCatalogLoading(false);
      }
    }
  }, []);

  const loadUsage = useCallback(async (refresh = false) => {
    const seq = ++usageReqSeqRef.current;
    setUsageLoading(true);
    setUsageError(null);
    try {
      const res = await fetch(`/api/pi/usage${refresh ? "?refresh=1" : ""}`, {
        cache: "no-store",
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        blocks?: UsageBlock[];
        fetchedAt?: string;
        error?: string;
      } | null;
      if (!mountedRef.current || seq !== usageReqSeqRef.current) return;
      if (res.ok && data && data.ok !== false) {
        setUsageBlocks(data.blocks ?? []);
        setUsageFetchedAt(data.fetchedAt ?? null);
      } else {
        setUsageError(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      if (!mountedRef.current || seq !== usageReqSeqRef.current) return;
      setUsageError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === usageReqSeqRef.current) {
        setUsageLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (editorMode === "catalog" && !catalogAutoLoadedRef.current) {
      catalogAutoLoadedRef.current = true;
      void loadCatalog(false);
    }
  }, [editorMode, loadCatalog]);

  useEffect(() => {
    if (section === "subscriptions" && !usageAutoLoadedRef.current) {
      usageAutoLoadedRef.current = true;
      void loadUsage(false);
    }
  }, [section, loadUsage]);

  const visibleUsageBlocks = usageBlocks.filter(
    (b) => b.status === "ok" || b.status === "rejected" || b.status === "error",
  );

  const filteredCatalog = catalogProviders.filter((p) => {
    const q = catalogQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      p.id.toLowerCase().includes(q) ||
      p.name.toLowerCase().includes(q) ||
      p.sampleModels.some((m) => m.toLowerCase().includes(q))
    );
  });

  const activeCatalogProvider =
    filteredCatalog.find((p) => p.id === selectedCatalogId) ??
    catalogProviders.find((p) => p.id === selectedCatalogId) ??
    filteredCatalog[0];

  const handleSaveCatalogProvider = async () => {
    if (!activeCatalogProvider) return;
    setCatalogSaving(true);
    try {
      const res = await fetch("/api/pi/catalog", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          providerId: activeCatalogProvider.id,
          apiKey: catalogApiKey.trim(),
        }),
      });
      const data = (await res.json()) as { ok?: boolean; modelCount?: number; error?: string };
      if (res.ok && data.ok) {
        setCatalogApiKey("");
        await loadConfig();
        showToast(
          isZh
            ? `已同步 ${activeCatalogProvider.id}（${data.modelCount ?? 0} 个模型）`
            : `Saved ${activeCatalogProvider.id} (${data.modelCount ?? 0} models)`,
        );
      } else {
        showToast(data.error || (isZh ? "保存失败" : "Save failed"));
      }
    } finally {
      setCatalogSaving(false);
    }
  };

  const showToast = (msg: string) => {
    setFeedback(msg);
    setTimeout(() => setFeedback((cur) => (cur === msg ? null : cur)), 2400);
  };

  const openConfigDir = async () => {
    await fetch("/api/pi/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "open_config_dir" }),
    });
  };

  const handleSaveBuiltin = async () => {
    if (!selectedProvider) return;
    if (!apiKeyInput.trim() && !proxyBaseUrl.trim() && !envPresent[selectedProvider]) return;
    const res = await fetch("/api/pi/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "save_api_key",
        provider: selectedProvider,
        apiKey: apiKeyInput.trim(),
        baseUrl: proxyBaseUrl.trim(),
      }),
    });
    if (res.ok) {
      setApiKeyInput("");
      await loadConfig();
      showToast(isZh ? `已保存 ${selectedProvider}` : `Saved ${selectedProvider}`);
    }
  };

  const handleSaveCustom = async () => {
    const models = customModels
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!customId.trim() || !customBaseUrl.trim() || models.length === 0) return;
    const res = await fetch("/api/pi/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "save_custom_provider",
        provider: customId.trim(),
        api: customApi,
        baseUrl: customBaseUrl.trim(),
        apiKey: customApiKey.trim(),
        models,
      }),
    });
    if (res.ok) {
      setCustomId("");
      setCustomBaseUrl("");
      setCustomApiKey("");
      setCustomModels("");
      await loadConfig();
      showToast(isZh ? "已保存自定义端点" : "Saved custom endpoint");
    }
  };

  const handleRemoveBuiltin = async (provider: string) => {
    const res = await fetch("/api/pi/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "remove_credential", provider }),
    });
    if (res.ok) await loadConfig();
  };

  const handleRemoveCustom = async (id: string) => {
    const res = await fetch("/api/pi/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "remove_custom_provider", provider: id }),
    });
    if (res.ok) await loadConfig();
  };

  const handleEditBuiltin = (cred: CredentialItem) => {
    setEditorMode("builtin");
    setSelectedProvider(cred.provider);
    setApiKeyInput("");
    setProxyBaseUrl(cred.baseUrl ?? "");
    if (cred.baseUrl) setShowAdvanced(true);
  };

  const handleEditCustom = (cp: CustomProviderItem) => {
    setEditorMode("custom");
    setCustomId(cp.id);
    setCustomApi(cp.api);
    setCustomBaseUrl(cp.baseUrl);
    setCustomApiKey("");
    setCustomModels(cp.models.join(", "));
  };

  const handleLaunchOAuth = async () => {
    await fetch("/api/pi/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "launch_oauth_terminal" }),
    });
  };

  const activeBuiltinMeta =
    BUILTIN_PROVIDERS.find((p) => p.id === selectedProvider) ?? BUILTIN_PROVIDERS[0];
  const hasEnvForSelected = Boolean(envPresent[selectedProvider]);

  return (
    <div
      className="modal-scrim-in glass-scrim fixed inset-0 z-[70] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="modal-glass-in relative flex h-[min(86vh,960px)] min-h-[540px] max-h-[90vh] w-full max-w-[920px] overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Dedicated glass plate leaf keeps backdrop-filter off the flex container */}
        <div
          aria-hidden="true"
          className="glass-modal pointer-events-none absolute inset-0 -z-10 rounded-2xl border"
        />

        {/* Left Navigation Rail */}
        <aside className="glass-rail-inner flex w-[204px] shrink-0 flex-col border-r p-3">
          <div className="px-2.5 pb-3 pt-1 text-[14px] font-semibold tracking-tight text-fg">
            {isZh ? "设置" : "Settings"}
          </div>
          <nav className="space-y-1">
            {(
              [
                ["general", isZh ? "通用设置" : "General", Settings],
                ["appearance", t("appearance.tab"), Sparkles],
                ["models", isZh ? "模型" : "Models", Database],
                ["agents", isZh ? "Agent 模型" : "Agent Models", Bot],
                ["neural", isZh ? "神经模型" : "Neural Models", Cpu],
                ["tools", isZh ? "搜索与视觉" : "Search & Vision", Globe],
                ["memory", isZh ? "物料记忆与 RAG" : "Parts Memory & RAG", Layers],
                ["audit", isZh ? "项目审计" : "Project Audit", BarChart3],
                ["subscriptions", isZh ? "订阅账号" : "Subscriptions", KeyRound],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSection(id)}
                className={cn(
                  "btn-press flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-[13px] font-medium transition duration-150",
                  section === id
                    ? "border-accent/40 bg-accent/[0.16] text-fg shadow-[inset_0_1px_0_var(--glass-rim-top),0_4px_16px_-10px_var(--pinion-accent)]"
                    : "border-transparent text-fg-muted hover:bg-raised/55 hover:text-fg",
                )}
              >
                <Icon
                  size={15}
                  className={cn("shrink-0 transition-colors", section === id && "text-accent")}
                />
                <span className="truncate">{label}</span>
              </button>
            ))}
          </nav>
        </aside>

        {/* Right Content Pane */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Top-right action bar */}
          <div className="flex shrink-0 items-center justify-end gap-2 px-5 pt-3.5 pb-1">
            {feedback && (
              <span className="expand-reveal mr-auto rounded-full bg-success/15 px-2.5 py-0.5 text-[11.5px] text-success">
                {feedback}
              </span>
            )}
            <button
              type="button"
              onClick={() => void loadConfig()}
              title={isZh ? "刷新配置" : "Refresh"}
              className="btn-press rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised/70 hover:text-fg"
            >
              <RefreshCw size={13} className={cn(loading && "animate-spin")} />
            </button>
            <button
              type="button"
              onClick={() => void openConfigDir()}
              className="btn-press flex items-center gap-1.5 rounded-lg border border-line-strong/80 bg-panel/60 px-2.5 py-1 text-[12px] text-fg-secondary transition hover:bg-raised hover:text-fg"
            >
              <FolderOpen size={13} />
              {isZh ? "打开配置文件" : "Open Config"}
            </button>
            <button
              type="button"
              onClick={onClose}
              title={isZh ? "关闭" : "Close"}
              className="btn-press rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised/70 hover:text-fg"
            >
              <X size={16} />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-2">
            <div key={section} className="settings-pane-in">
            {/* SECTION: APPEARANCE & MOTION */}
            {section === "appearance" && <AppearanceSettingsSection />}

            {/* SECTION: SEARCH, VISION & OCR */}
            {section === "tools" && <ToolsSettingsSection onFeedback={showToast} />}

            {/* SECTION: LOCAL EDA NEURAL MODELS */}
            {section === "neural" && <NeuralModelsSettingsSection onFeedback={showToast} />}

            {/* SECTION: PARTS MEMORY & HYBRID RAG */}
            {section === "memory" && (
              <PartsMemorySettingsSection
                onFeedback={showToast}
                onOpenLibrary={onOpenPartsMemory}
              />
            )}

            {/* SECTION: PROJECT AUDIT & TELEMETRY */}
            {section === "audit" && (
              <ProjectAuditSection isZh={isZh} onFeedback={showToast} />
            )}

            {/* SECTION: GENERAL */}
            {section === "general" && (
              <div className="divide-y divide-line">
                {/* Language row */}
                <div className="flex items-center justify-between py-4 first:pt-1">
                  <div>
                    <div className="text-[13.5px] font-medium text-fg">
                      {isZh ? "语言" : "Language"}
                    </div>
                    <div className="mt-0.5 text-[12px] text-fg-subtle">
                      {isZh ? "切换控制台界面显示语言" : "Switch console display language"}
                    </div>
                  </div>
                  <SelectDropdown
                    value={locale}
                    onChange={(v) => setLocale(v as Locale)}
                    options={LOCALE_OPTIONS.map((opt) => ({ value: opt.id, label: opt.label }))}
                    className="w-36"
                    buttonClassName="bg-app text-[13px]"
                  />
                </div>

                {/* Appearance cards */}
                <div className="py-5">
                  <div className="mb-3 text-[13.5px] font-medium text-fg">
                    {isZh ? "外观" : "Appearance"}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    {themes.map((item) => {
                      const active = item.id === theme;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => setTheme(item.id)}
                          className={cn(
                            "flex items-center justify-between rounded-xl border px-4 py-3.5 text-left transition",
                            active
                              ? "border-accent bg-raised/60 text-fg"
                              : "border-line-strong/70 bg-app/40 text-fg-secondary hover:bg-raised/40 hover:text-fg",
                          )}
                        >
                          <div className="flex items-center gap-2.5">
                            <ThemeSwatch theme={item} />
                            <span className="text-[13px] font-medium">{item.label}</span>
                          </div>
                          {active && <Check size={14} className="text-accent" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* ACK notification & sound preferences */}
                <AttentionSettingsSection />

                {/* AFK unattended auto-decision mode */}
                <AfkSettingsSection onFeedback={showToast} />

                {/* Config path info */}
                {piHome && (
                  <div className="py-4">
                    <div className="text-[13px] font-medium text-fg">
                      {isZh ? "独立 Pi 配置目录" : "Isolated Pi Home"}
                    </div>
                    <div className="mt-1 break-all font-mono text-[11.5px] text-fg-subtle">
                      {piHome}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* SECTION: MODELS */}
            {section === "models" && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-[15px] font-semibold text-fg">
                    {isZh ? "模型" : "Models"}
                  </h3>
                  <p className="mt-1 text-[12.5px] text-fg-subtle">
                    {isZh
                      ? "填入各提供商的 API 密钥即可使用其模型。"
                      : "Enter API keys for built-in or custom providers to enable their models."}
                  </p>
                </div>

                {/* Configured providers list */}
                {(credentials.length > 0 || customProviders.length > 0) && (
                  <div className="space-y-2.5">
                    {credentials
                      .filter((cred) => !customProviders.some((cp) => cp.id === cred.provider))
                      .map((cred) => (
                      <div
                        key={`cred-${cred.provider}`}
                        className="flex items-center gap-2.5 rounded-xl border border-line-strong/80 bg-app/45 px-4 py-3"
                      >
                        <span className="text-[13.5px] font-semibold text-fg">
                          {cred.provider}
                        </span>
                        {cred.type !== "api_key" && (
                          <span className="rounded-md border border-line-strong px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                            {cred.type}
                          </span>
                        )}
                        <span className="h-2 w-2 rounded-full bg-success" />
                        <div className="ml-auto flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleEditBuiltin(cred)}
                            className="rounded-lg border border-line-strong px-2.5 py-1 text-[12px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                          >
                            {isZh ? "编辑" : "Edit"}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleRemoveBuiltin(cred.provider)}
                            className="rounded-lg px-2 py-1 text-[12px] text-danger-soft transition hover:bg-danger/10"
                          >
                            {isZh ? "删除" : "Delete"}
                          </button>
                        </div>
                      </div>
                    ))}

                    {customProviders.map((cp) => (
                      <div
                        key={`custom-${cp.id}`}
                        className="flex items-center gap-2.5 rounded-xl border border-line-strong/80 bg-app/45 px-4 py-3"
                      >
                        <span className="text-[13.5px] font-semibold text-fg">{cp.id}</span>
                        <span className="rounded-md border border-line-strong px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                          {isZh ? "自定义" : "Custom"}
                        </span>
                        <span className="h-2 w-2 rounded-full bg-success" />
                        <div className="ml-auto flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleEditCustom(cp)}
                            className="rounded-lg border border-line-strong px-2.5 py-1 text-[12px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                          >
                            {isZh ? "编辑" : "Edit"}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleRemoveCustom(cp.id)}
                            className="rounded-lg px-2 py-1 text-[12px] text-danger-soft transition hover:bg-danger/10"
                          >
                            {isZh ? "删除" : "Delete"}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Segmented Add/Edit Card */}
                <div className="rounded-2xl border border-line-strong/70 bg-app/50 p-4">
                  <div className="inline-flex rounded-xl bg-raised/70 p-1 text-[12.5px]">
                    <button
                      type="button"
                      onClick={() => setEditorMode("builtin")}
                      className={cn(
                        "rounded-lg px-3.5 py-1.5 font-medium transition",
                        editorMode === "builtin"
                          ? "bg-panel text-fg shadow-sm"
                          : "text-fg-muted hover:text-fg",
                      )}
                    >
                      {isZh ? "内置提供商 (39)" : "Built-in (39)"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditorMode("catalog")}
                      className={cn(
                        "rounded-lg px-3.5 py-1.5 font-medium transition",
                        editorMode === "catalog"
                          ? "bg-panel text-fg shadow-sm"
                          : "text-fg-muted hover:text-fg",
                      )}
                    >
                      {isZh ? "models.dev 目录 (327+)" : "models.dev (327+)"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditorMode("custom")}
                      className={cn(
                        "rounded-lg px-3.5 py-1.5 font-medium transition",
                        editorMode === "custom"
                          ? "bg-panel text-fg shadow-sm"
                          : "text-fg-muted hover:text-fg",
                      )}
                    >
                      {isZh ? "自定义模型 API" : "Custom Model API"}
                    </button>
                  </div>

                  {editorMode === "catalog" ? (
                    <div className="mt-3.5 space-y-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[12px] text-fg-subtle">
                          {isZh
                            ? "直连开源 models.dev 实时目录（含 MiniMax / 智谱 / 百炼 / Kimi / 火山等全部 Coding Plan），选中填 Key 自动写入 models.json。"
                            : "Syncs live providers and Coding Plans from models.dev into pi-home/models.json."}
                        </p>
                        <button
                          type="button"
                          onClick={() => void loadCatalog(true)}
                          disabled={catalogLoading}
                          className="flex shrink-0 items-center gap-1 rounded-lg border border-line-strong px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                        >
                          <RefreshCw size={12} className={cn(catalogLoading && "animate-spin")} />
                          {isZh ? "同步最新" : "Sync"}
                        </button>
                      </div>
                      {catalogError && (
                        <div className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-[11.5px] text-warning-soft">
                          {isZh ? `目录同步失败：${catalogError}` : `Catalog sync failed: ${catalogError}`}
                        </div>
                      )}

                      <div>
                        <input
                          value={catalogQuery}
                          onChange={(e) => setCatalogQuery(e.target.value)}
                          placeholder={
                            isZh
                              ? "搜索提供商或模型，例如 minimax-cn-coding-plan / zhipuai / alibaba..."
                              : "Filter providers or models..."
                          }
                          className="w-full rounded-xl border border-line-strong bg-panel px-3 py-2 text-[12.5px] text-fg focus:border-accent focus:outline-none"
                        />
                      </div>

                      <div>
                        <label className="mb-1.5 flex items-center justify-between text-[12px] font-medium text-fg-secondary">
                          <span>{isZh ? "选择提供商" : "Provider"}</span>
                          <span className="font-mono text-[11px] text-fg-faint">
                            {filteredCatalog.length} / {catalogProviders.length}
                            {catalogUpdatedAt ? ` · ${catalogUpdatedAt.slice(0, 10)}` : ""}
                          </span>
                        </label>
                        <SelectDropdown
                          value={activeCatalogProvider?.id ?? ""}
                          onChange={(v) => setSelectedCatalogId(v)}
                          options={filteredCatalog.map((p) => ({
                            value: p.id,
                            label: p.id,
                            badge: String(p.modelCount),
                          }))}
                          mono
                          buttonClassName="py-2 text-[12.5px]"
                        />
                        {activeCatalogProvider && (
                          <div className="mt-1.5 space-y-0.5 rounded-lg bg-raised/40 px-3 py-2 text-[11px] text-fg-subtle">
                            <div className="font-mono text-fg-secondary">
                              {activeCatalogProvider.piApi} · {activeCatalogProvider.api}
                            </div>
                            <div className="truncate">
                              {isZh ? "包含模型：" : "Models: "}
                              {activeCatalogProvider.sampleModels.join(", ")}
                            </div>
                          </div>
                        )}
                      </div>

                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-fg-secondary">
                          {isZh ? "API 密钥 / Coding Plan Key" : "API Key / Coding Plan Key"}
                        </label>
                        <input
                          type="password"
                          value={catalogApiKey}
                          onChange={(e) => setCatalogApiKey(e.target.value)}
                          placeholder={
                            activeCatalogProvider?.env?.[0]
                              ? `sk-... (${activeCatalogProvider.env[0]})`
                              : "sk-..."
                          }
                          className="w-full rounded-xl border border-line-strong bg-panel px-3 py-2 font-mono text-[12.5px] text-fg focus:border-accent focus:outline-none"
                        />
                      </div>

                      <div className="flex justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => void handleSaveCatalogProvider()}
                          disabled={!activeCatalogProvider || catalogSaving}
                          className="rounded-xl bg-primary px-4 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-40"
                        >
                          {catalogSaving
                            ? isZh
                              ? "写入中..."
                              : "Saving..."
                            : isZh
                              ? "写入配置并启用"
                              : "Save & Enable"}
                        </button>
                      </div>
                    </div>
                  ) : editorMode === "builtin" ? (
                    <div className="mt-3.5 space-y-3.5">
                      <p className="text-[12px] text-fg-subtle">
                        {isZh
                          ? "从内置目录中选择 DeepSeek、OpenAI、Anthropic、智谱 GLM、通义千问、Kimi 等提供商，填入其 API 密钥即可使用。"
                          : "Choose a built-in provider and enter its API key."}
                      </p>

                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-fg-secondary">
                          {isZh ? "提供商" : "Provider"}
                        </label>
                        <SelectDropdown
                          value={selectedProvider}
                          onChange={(v) => setSelectedProvider(v)}
                          options={BUILTIN_PROVIDERS.map((p) => ({ value: p.id, label: p.id }))}
                          buttonClassName="py-2 text-[13px]"
                        />
                      </div>

                      <div>
                        <label className="mb-1.5 block text-[12px] font-medium text-fg-secondary">
                          {isZh ? "API 密钥" : "API Key"}
                        </label>
                        <input
                          type="password"
                          value={apiKeyInput}
                          onChange={(e) => setApiKeyInput(e.target.value)}
                          placeholder={
                            isZh
                              ? `留空使用环境认证 (${activeBuiltinMeta.envVar})`
                              : `Leave empty to use env (${activeBuiltinMeta.envVar})`
                          }
                          className="w-full rounded-xl border border-line-strong bg-panel px-3 py-2 font-mono text-[12.5px] text-fg focus:border-accent focus:outline-none"
                        />
                        <p
                          className={cn(
                            "mt-1.5 text-[11.5px]",
                            hasEnvForSelected ? "text-success" : "text-warning-soft",
                          )}
                        >
                          {hasEnvForSelected
                            ? isZh
                              ? `已检测到环境变量 ${activeBuiltinMeta.envVar}。`
                              : `Detected environment variable ${activeBuiltinMeta.envVar}.`
                            : isZh
                              ? `未检测到环境变量。请填写 API 密钥，或设置环境变量 ${activeBuiltinMeta.envVar}。`
                              : `Environment variable not detected. Enter an API key or set ${activeBuiltinMeta.envVar}.`}
                        </p>
                      </div>

                      <div className="border-t border-line/80 pt-2.5">
                        <button
                          type="button"
                          onClick={() => setShowAdvanced((v) => !v)}
                          className="flex items-center gap-1 text-[12px] text-fg-muted hover:text-fg"
                        >
                          <ChevronRight
                            size={13}
                            className={cn("transition-transform", showAdvanced && "rotate-90")}
                          />
                          {isZh ? "自定义设置" : "Advanced Settings"}
                        </button>
                        {showAdvanced && (
                          <div className="mt-2.5">
                            <label className="mb-1 block text-[11.5px] text-fg-subtle">
                              {isZh ? "代理 Base URL（可选）" : "Proxy Base URL (optional)"}
                            </label>
                            <input
                              value={proxyBaseUrl}
                              onChange={(e) => setProxyBaseUrl(e.target.value)}
                              placeholder="https://api.example.com/v1"
                              className="w-full rounded-xl border border-line-strong bg-panel px-3 py-2 font-mono text-[12px] text-fg focus:border-accent focus:outline-none"
                            />
                          </div>
                        )}
                      </div>

                      <div className="flex justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            setApiKeyInput("");
                            setProxyBaseUrl("");
                          }}
                          className="rounded-xl border border-line-strong px-4 py-1.5 text-[12.5px] text-fg-secondary transition hover:bg-raised"
                        >
                          {isZh ? "取消" : "Cancel"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSaveBuiltin()}
                          disabled={!apiKeyInput.trim() && !proxyBaseUrl.trim()}
                          className="rounded-xl bg-primary px-4 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-40"
                        >
                          {isZh ? "保存" : "Save"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-3.5 space-y-3">
                      <p className="text-[12px] text-fg-subtle">
                        {isZh
                          ? "接入 Ollama、LM Studio、OneAPI / NewAPI 等兼容端点，自动写入 pi-home/models.json。"
                          : "Add Ollama, LM Studio, or any OpenAI/Anthropic-compatible endpoint."}
                      </p>
                      <div className="grid grid-cols-2 gap-2.5">
                        <input
                          value={customId}
                          onChange={(e) => setCustomId(e.target.value)}
                          placeholder={isZh ? "提供商 ID（如 ollama / New API）" : "Provider ID (e.g. ollama / new-api)"}
                          className="rounded-xl border border-line-strong bg-panel px-3 py-2 font-mono text-[12px] focus:border-accent focus:outline-none"
                        />
                        <SelectDropdown
                          value={customApi}
                          onChange={(v) => setCustomApi(v)}
                          mono
                          buttonClassName="py-2"
                          options={[
                            { value: "openai-completions", label: "openai-completions" },
                            { value: "openai-responses", label: "openai-responses" },
                            { value: "anthropic-messages", label: "anthropic-messages" },
                            {
                              value: "google-generative-ai",
                              label: "google-generative-ai",
                              badge: isZh ? "Gemini 原生" : "Gemini",
                            },
                            {
                              value: "google-vertex",
                              label: "google-vertex",
                              badge: "Vertex AI",
                            },
                            { value: "mistral-conversations", label: "mistral-conversations" },
                          ]}
                        />
                      </div>
                      <input
                        value={customBaseUrl}
                        onChange={(e) => setCustomBaseUrl(e.target.value)}
                        placeholder="Base URL (e.g. http://localhost:11434/v1)"
                        className="w-full rounded-xl border border-line-strong bg-panel px-3 py-2 font-mono text-[12px] focus:border-accent focus:outline-none"
                      />
                      <input
                        type="password"
                        value={customApiKey}
                        onChange={(e) => setCustomApiKey(e.target.value)}
                        placeholder={isZh ? "API 密钥（Ollama 可留空）" : "API Key (optional for local)"}
                        className="w-full rounded-xl border border-line-strong bg-panel px-3 py-2 font-mono text-[12px] focus:border-accent focus:outline-none"
                      />
                      <input
                        value={customModels}
                        onChange={(e) => setCustomModels(e.target.value)}
                        placeholder={
                          isZh
                            ? "模型 ID（逗号分隔，如 deepseek-chat, qwen2.5-coder:7b）"
                            : "Model IDs (comma-separated)"
                        }
                        className="w-full rounded-xl border border-line-strong bg-panel px-3 py-2 font-mono text-[12px] focus:border-accent focus:outline-none"
                      />
                      <div className="flex justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            setCustomId("");
                            setCustomBaseUrl("");
                            setCustomApiKey("");
                            setCustomModels("");
                          }}
                          className="rounded-xl border border-line-strong px-4 py-1.5 text-[12.5px] text-fg-secondary transition hover:bg-raised"
                        >
                          {isZh ? "取消" : "Cancel"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleSaveCustom()}
                          disabled={!customId.trim() || !customBaseUrl.trim() || !customModels.trim()}
                          className="rounded-xl bg-primary px-4 py-1.5 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-40"
                        >
                          {isZh ? "保存" : "Save"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* SECTION: AGENT MODELS */}
            {section === "agents" && (
              <AgentModelsSection isZh={isZh} onFeedback={showToast} />
            )}

            {/* SECTION: SUBSCRIPTIONS (OAUTH) */}
            {section === "subscriptions" && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-[15px] font-semibold text-fg">
                    {isZh ? "订阅账号直登" : "Subscription Sign-In"}
                  </h3>
                  <p className="mt-1 text-[12.5px] text-fg-subtle">
                    {isZh
                      ? "直接使用你已付费的 ChatGPT / Codex、GitHub Copilot、Kimi Code、SuperGrok 等订阅额度，凭据自动保存到独立 pi-home/auth.json。"
                      : "Sign in with your existing ChatGPT/Codex, GitHub Copilot, Kimi Code, or SuperGrok subscription."}
                  </p>
                </div>

                <div className="rounded-2xl border border-line-strong/70 bg-app/50 p-4">
                  <div className="mb-3 flex items-center justify-between">
                    <div>
                      <div className="text-[13.5px] font-medium text-fg">
                        {isZh ? "实时订阅用量 (pi-usage-meters)" : "Live Subscription Usage"}
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-fg-subtle">
                        {usageFetchedAt
                          ? `${isZh ? "更新时间" : "Updated"}: ${new Date(usageFetchedAt).toLocaleTimeString()}`
                          : isZh
                            ? "自动检测已配置的 MiniMax Token Plan、Codex、Copilot、Kimi、GLM、Claude 等额度"
                            : "Checks configured MiniMax, Codex, Copilot, Kimi, GLM, and Claude quotas."}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadUsage(true)}
                      disabled={usageLoading}
                      className="flex items-center gap-1.5 rounded-lg border border-line-strong px-2.5 py-1 text-[12px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                    >
                      <RefreshCw size={12} className={cn(usageLoading && "animate-spin")} />
                      {isZh ? "刷新用量" : "Refresh"}
                    </button>
                  </div>

                  {usageLoading && visibleUsageBlocks.length === 0 && !usageFetchedAt ? (
                    <div className="flex min-h-[56px] items-center justify-center text-center text-[12px] text-fg-subtle">
                      {isZh ? "正在查询各订阅剩余额度..." : "Checking subscription quotas..."}
                    </div>
                  ) : usageError && visibleUsageBlocks.length === 0 ? (
                    <div className="flex min-h-[56px] items-center rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-3 text-[12px] text-warning-soft">
                      {isZh
                        ? `订阅用量查询失败：${usageError}`
                        : `Failed to check subscription quotas: ${usageError}`}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {usageError && (
                        <div className="rounded-xl border border-warning/35 bg-warning/10 px-3.5 py-2 text-[11.5px] text-warning-soft">
                          {isZh
                            ? `刷新失败：${usageError}`
                            : `Refresh failed: ${usageError}`}
                        </div>
                      )}
                      {visibleUsageBlocks.map((b) => {
                        const bodyLines =
                          b.lines.length > 1 &&
                          b.lines[0].toLowerCase().startsWith(b.name.toLowerCase())
                            ? b.lines.slice(1)
                            : b.lines;
                        return (
                          <div
                            key={b.name}
                            className="rounded-xl border border-line bg-panel/70 px-3.5 py-2.5"
                          >
                            <div className="flex items-center justify-between text-[12.5px] font-medium text-fg">
                              <span>{b.name}</span>
                              <span
                                className={cn(
                                  "rounded-md px-1.5 py-0.5 text-[10.5px]",
                                  b.status === "ok"
                                    ? "bg-success/15 text-success"
                                    : "bg-warning/15 text-warning-soft",
                                )}
                              >
                                {b.status === "ok"
                                  ? isZh
                                    ? "正常"
                                    : "OK"
                                  : b.hint || b.detail || b.status}
                              </span>
                            </div>
                            {bodyLines.length > 0 && (
                              <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-fg-secondary">
                                {bodyLines.join("\n")}
                              </pre>
                            )}
                            {b.status === "ok" && b.hint && (
                              <p className="mt-1 text-[11px] text-fg-faint">{b.hint}</p>
                            )}
                          </div>
                        );
                      })}
                      {visibleUsageBlocks.length === 0 && (
                        <div className="flex min-h-[56px] items-center rounded-xl border border-dashed border-line px-3.5 py-3 text-[12px] text-fg-subtle">
                          {isZh
                            ? "暂未检测到可查询额度的订阅账号（普通按量 Key 不会计入订阅窗口）。配置 Coding Plan 或完成 OAuth 登录后点击刷新即可显示。"
                            : "No active subscription meters detected yet."}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="rounded-2xl border border-line-strong/70 bg-app/50 p-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="text-[13.5px] font-medium text-fg">
                        {isZh ? "发起官方 OAuth / 验证码登录" : "Launch Official OAuth / Device Login"}
                      </div>
                      <p className="mt-1 text-[12px] text-fg-subtle">
                        {isZh
                          ? "点击右侧按钮弹出隔离环境的 Pi 登录终端，输入 /login 选择对应订阅即可完成授权。"
                          : "Opens an isolated Pi terminal. Run /login and pick your subscription provider."}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleLaunchOAuth()}
                      className="flex shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2 text-[12.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
                    >
                      <ExternalLink size={13} />
                      {isZh ? "打开 /login 终端" : "Open /login"}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5 text-[12px]">
                  {[
                    { name: "Google AI Ultra", id: "google-ai-ultra" },
                    { name: "ChatGPT / Codex", id: "openai / openai-codex" },
                    { name: "GitHub Copilot", id: "github-copilot" },
                    { name: "Kimi Code 会员", id: "kimi-coding" },
                    { name: "SuperGrok / X Premium", id: "xai" },
                  ].map((item) => (
                    <div
                      key={item.id}
                      className="rounded-xl border border-line bg-app/40 px-3.5 py-2.5"
                    >
                      <div className="font-medium text-fg">{item.name}</div>
                      <div className="mt-0.5 font-mono text-[11px] text-fg-faint">{item.id}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
