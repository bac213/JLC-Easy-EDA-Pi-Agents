"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  HardDrive,
  Info,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  ShieldX,
  Sparkles,
  Zap,
} from "lucide-react";
import type {
  NeuralExecutionDevice,
  NeuralModelId,
  StoredNeuralConfig,
} from "@/lib/eda/neural-config";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";

export interface NeuralModelRuntimeItem {
  id: string;
  roster?: string;
  version?: string;
  path?: string;
  exists?: boolean;
  bytes?: number;
  shaVerified?: boolean | null;
  fileFingerprint?: string | null;
  enabled?: boolean;
}

export interface NeuralRuntimeStatusView {
  ok?: boolean;
  enabled?: boolean;
  disabledReason?: string;
  manifestPath?: string | null;
  modelsDir?: string | null;
  pythonCandidates?: string[];
  pythonBin?: string | null;
  runtimeBackend?: "builtin-node" | "python" | null;
  runtimeReady?: boolean | null;
  ortVersion?: string | null;
  providers?: string[];
  availableProviders?: string[];
  activeDevice?: string;
  vramUsedMb?: number | null;
  models?: NeuralModelRuntimeItem[];
  lastInfer?: {
    modelId: string;
    ok: boolean;
    at: number;
    code?: string;
    providerUsed?: string;
  };
  lastError?: string;
}

export interface RustCoreStatusView {
  ok?: boolean;
  available?: boolean;
  binaryPath?: string | null;
  workerAlive?: boolean;
  gnnModelAvailable?: boolean;
  gnnModelPath?: string | null;
  gnnTemplatesAvailable?: boolean;
}

export interface NeuralSmokeInferView {
  ok?: boolean;
  modelId?: string;
  providerUsed?: string;
  latencyMs?: number;
  error?: string;
  code?: string;
}

export interface NeuralTestResultView {
  ok: boolean;
  daemonOnline?: boolean;
  runtimeReady?: boolean | null;
  runtimeBackend?: "builtin-node" | "python" | null;
  ortVersion?: string | null;
  pythonBin?: string | null;
  availableProviders?: string[];
  providers?: string[];
  vramUsedMb?: number | null;
  vramTotalMb?: number | null;
  smokeInfer?: NeuralSmokeInferView | null;
  hint?: string | null;
  error?: string | null;
}

export interface NeuralModelsSettingsSectionProps {
  onFeedback?: (msg: string) => void;
  initialConfig?: StoredNeuralConfig;
  initialRuntimeStatus?: NeuralRuntimeStatusView | null;
  initialRustCoreStatus?: RustCoreStatusView | null;
}

interface RosterModelMeta {
  id: NeuralModelId;
  rosterName: string;
  titleZh: string;
  titleEn: string;
  stageTag: string;
  descZh: string;
  descEn: string;
  defaultVersion: string;
  defaultBytes: number;
}

const INITIAL_NEURAL_CONFIG: StoredNeuralConfig = {
  enabled: true,
  device: "auto",
  vramWarnGb: 12,
  vramHardLimitGb: 13.5,
  idleUnloadSec: 60,
  models: {
    draft: true,
    draft_judge: true,
    macro: true,
    micro_fast: true,
    micro_turbo: true,
    micro_judge_balanced: true,
    micro_judge_copper: true,
  },
};

const DEVICE_OPTIONS: ReadonlyArray<{
  id: NeuralExecutionDevice;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}> = [
  {
    id: "auto",
    labelZh: "自动优选 (auto)",
    labelEn: "Auto (auto)",
    descZh: "默认内置免 Python (DirectML GPU → CPU)；配置 Python 后可优选 CUDA",
    descEn: "Built-in no-Python (DirectML GPU → CPU); optional Python unlocks CUDA",
  },
  {
    id: "cuda",
    labelZh: "NVIDIA CUDA (cuda)",
    labelEn: "NVIDIA CUDA (cuda)",
    descZh: "NVIDIA 独显优先，低延迟高吞吐",
    descEn: "NVIDIA GPU acceleration, lowest latency",
  },
  {
    id: "directml",
    labelZh: "Windows DirectML (directml)",
    labelEn: "Windows DirectML (directml)",
    descZh: "Windows 通用 GPU 加速（AMD / Intel / NVIDIA）",
    descEn: "Windows universal GPU (AMD / Intel / NVIDIA)",
  },
  {
    id: "cpu",
    labelZh: "纯 CPU (cpu)",
    labelEn: "CPU Only (cpu)",
    descZh: "零显存占用，最大兼容性",
    descEn: "Zero VRAM usage, maximum compatibility",
  },
];

const MODEL_ROSTER: readonly RosterModelMeta[] = [
  {
    id: "draft",
    rosterName: "Draft",
    titleZh: "Draft 图稿",
    titleEn: "Draft",
    stageTag: "S3 · SCH",
    descZh: "S3 原理图分块与流序先验",
    descEn: "S3 schematic block grouping & flow prior",
    defaultVersion: "v4.0.0-apache2 (draft_v35)",
    defaultBytes: 7_423_777,
  },
  {
    id: "draft_judge",
    rosterName: "Draft-Judge",
    titleZh: "Draft-Judge 图稿裁判",
    titleEn: "Draft-Judge",
    stageTag: "S4 · SCH",
    descZh: "S4 原理图美学评分",
    descEn: "S4 schematic aesthetics critic",
    defaultVersion: "v4.0.0-apache2 (draft_judge_v4)",
    defaultBytes: 4_301_218,
  },
  {
    id: "macro",
    rosterName: "Macro",
    titleZh: "Macro 大局",
    titleEn: "Macro",
    stageTag: "P1 · PCB",
    descZh: "P1 整板低 HPWL 宏规划",
    descEn: "P1 full-board low-HPWL macro floorplan",
    defaultVersion: "v4.0.0-apache2 (macro_v25)",
    defaultBytes: 6_853_209,
  },
  {
    id: "micro_fast",
    rosterName: "Micro",
    titleZh: "Micro 极速 Top-2",
    titleEn: "Micro Fast Top-2",
    stageTag: "P2 · Fast",
    descZh: "P2 局部流匹配（K=12 · NMS Top-2）",
    descEn: "P2 local flow-matching placement (K=12 · NMS Top-2)",
    defaultVersion: "v4.0.0-apache2-top2 (guard)",
    defaultBytes: 8_848_345,
  },
  {
    id: "micro_turbo",
    rosterName: "Micro",
    titleZh: "Micro 难板 Top-4",
    titleEn: "Micro Turbo Top-4",
    stageTag: "P2 · Turbo",
    descZh: "P2 局部精摆（K=12 · NMS Top-4）",
    descEn: "P2 local precision placement (K=12 · NMS Top-4)",
    defaultVersion: "v4.0.0-apache2-top4 (guard)",
    defaultBytes: 8_848_345,
  },
  {
    id: "micro_judge_balanced",
    rosterName: "Micro-Judge",
    titleZh: "Micro-Judge 均衡裁判",
    titleEn: "Micro-Judge Balanced",
    stageTag: "P2 · Rank",
    descZh: "P2 VeriHGN 候选排序",
    descEn: "P2 VeriHGN balanced candidate ranking",
    defaultVersion: "v4.0.0-apache2 (verihgn-bal)",
    defaultBytes: 5_373_144,
  },
  {
    id: "micro_judge_copper",
    rosterName: "Micro-Judge",
    titleZh: "Micro-Judge 极限铜线裁判",
    titleEn: "Micro-Judge Copper",
    stageTag: "P2 · Copper",
    descZh: "P2 VeriHGN 高密走线排序",
    descEn: "P2 VeriHGN high-density copper routing ranking",
    defaultVersion: "v4.0.0-apache2 (verihgn-cu)",
    defaultBytes: 5_373_141,
  },
];

function formatProviderTag(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "cuda" || lower === "cudaexecutionprovider") return "CUDA";
  if (lower === "directml" || lower === "dml" || lower === "dmlexecutionprovider") return "DirectML";
  if (lower === "cpu" || lower === "cpuexecutionprovider") return "CPU";
  if (lower === "tensorrt" || lower === "tensorrtexecutionprovider") return "TensorRT";
  if (lower === "rocm" || lower === "rocmexecutionprovider") return "ROCm";
  return raw.trim();
}

function formatSizeMb(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "--";
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function parseBytesFromFingerprint(fp?: string | null): number | null {
  if (!fp || typeof fp !== "string") return null;
  const firstPart = fp.split(":")[0]?.trim();
  if (!firstPart) return null;
  const n = Number(firstPart);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function Switch({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "btn-press relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition disabled:opacity-45",
        checked ? "border-accent/60 bg-accent" : "border-line-strong bg-raised",
      )}
    >
      <span
        className={cn(
          "inline-block h-3.5 w-3.5 rounded-full shadow-sm transition-transform",
          checked ? "translate-x-[18px] bg-primary-fg" : "translate-x-[2px] bg-fg-muted",
        )}
      />
    </button>
  );
}

export function NeuralModelsSettingsSection({
  onFeedback,
  initialConfig,
  initialRuntimeStatus = null,
  initialRustCoreStatus = null,
}: NeuralModelsSettingsSectionProps) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [config, setConfig] = useState<StoredNeuralConfig>(() => ({
    ...INITIAL_NEURAL_CONFIG,
    ...(initialConfig ?? {}),
    models: {
      ...INITIAL_NEURAL_CONFIG.models,
      ...(initialConfig?.models ?? {}),
    },
  }));
  const [runtimeStatus, setRuntimeStatus] = useState<NeuralRuntimeStatusView | null>(
    initialRuntimeStatus,
  );
  const [rustCoreStatus, setRustCoreStatus] = useState<RustCoreStatusView | null>(
    initialRustCoreStatus,
  );
  const [configPath, setConfigPath] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [testing, setTesting] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveBanner, setSaveBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [testResult, setTestResult] = useState<NeuralTestResultView | null>(null);

  const fetchNeuralSettings = useCallback(async () => {
    const res = await fetch("/api/settings/neural", { cache: "no-store" });
    const envelope = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      data?: {
        config?: StoredNeuralConfig;
        runtimeStatus?: NeuralRuntimeStatusView | null;
        rustCoreStatus?: RustCoreStatusView | null;
        configPath?: string;
      };
    };
    return { res, envelope };
  }, []);

  const applyLoadedPayload = useCallback(
    (
      res: Response,
      envelope: {
        ok?: boolean;
        error?: string;
        data?: {
          config?: StoredNeuralConfig;
          runtimeStatus?: NeuralRuntimeStatusView | null;
          rustCoreStatus?: RustCoreStatusView | null;
          configPath?: string;
        };
      },
    ) => {
      if (!res.ok || !envelope.ok || !envelope.data) {
        setLoadError(envelope.error || `HTTP ${res.status}`);
        return;
      }
      setLoadError(null);
      if (envelope.data.config) {
        setConfig({
          ...INITIAL_NEURAL_CONFIG,
          ...envelope.data.config,
          models: {
            ...INITIAL_NEURAL_CONFIG.models,
            ...(envelope.data.config.models ?? {}),
          },
        });
      }
      setRuntimeStatus(envelope.data.runtimeStatus ?? null);
      setRustCoreStatus(envelope.data.rustCoreStatus ?? null);
      setConfigPath(envelope.data.configPath ?? "");
    },
    [],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const { res, envelope } = await fetchNeuralSettings();
      applyLoadedPayload(res, envelope);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyLoadedPayload, fetchNeuralSettings]);

  useEffect(() => {
    let active = true;
    void fetchNeuralSettings()
      .then(({ res, envelope }) => {
        if (!active) return;
        applyLoadedPayload(res, envelope);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [applyLoadedPayload, fetchNeuralSettings]);

  const handleSave = async () => {
    setSaving(true);
    setSaveBanner(null);
    try {
      const res = await fetch("/api/settings/neural", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: config.enabled,
          device: config.device,
          vramWarnGb: config.vramWarnGb,
          vramHardLimitGb: config.vramHardLimitGb,
          idleUnloadSec: config.idleUnloadSec,
          pythonBin: config.pythonBin ?? "",
          models: config.models,
        }),
      });
      const envelope = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        data?: {
          config?: StoredNeuralConfig;
          reloaded?: boolean;
          runtimeStatus?: NeuralRuntimeStatusView | null;
          configPath?: string;
        };
      };
      if (!res.ok || !envelope.ok || !envelope.data) {
        const msg = envelope.error || (isZh ? "保存失败" : "Save failed");
        setSaveBanner({ ok: false, text: msg });
        onFeedback?.(msg);
        return;
      }
      if (envelope.data.config) {
        setConfig({
          ...INITIAL_NEURAL_CONFIG,
          ...envelope.data.config,
          models: {
            ...INITIAL_NEURAL_CONFIG.models,
            ...(envelope.data.config.models ?? {}),
          },
        });
      }
      if (envelope.data.runtimeStatus !== undefined) {
        setRuntimeStatus(envelope.data.runtimeStatus);
      }
      if (envelope.data.configPath) {
        setConfigPath(envelope.data.configPath);
      }
      const text = envelope.data.reloaded
        ? isZh
          ? "已保存并热重载 daemon 神经运行时"
          : "Saved & hot-reloaded daemon neural runtime"
        : isZh
          ? "配置已保存（守护进程未在线，重启后自动生效）"
          : "Saved (daemon offline; will apply on next start)";
      setSaveBanner({ ok: true, text });
      onFeedback?.(text);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSaveBanner({ ok: false, text: msg });
      onFeedback?.(msg);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch("/api/settings/neural", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "test" }),
      });
      const envelope = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        daemonOnline?: boolean;
        data?: NeuralTestResultView;
      };
      if (!res.ok || !envelope.ok) {
        const errResult: NeuralTestResultView = {
          ...(envelope.data ?? {}),
          ok: false,
          daemonOnline: envelope.daemonOnline ?? false,
          error:
            envelope.error ||
            envelope.data?.error ||
            (isZh ? `检测失败 (HTTP ${res.status})` : `Probe failed (HTTP ${res.status})`),
        };
        setTestResult(errResult);
        onFeedback?.(errResult.error || (isZh ? "GPU 自检失败" : "GPU test failed"));
        return;
      }

      const payload = envelope.data ?? ({ ok: true } as NeuralTestResultView);
      const normalized: NeuralTestResultView = {
        ...payload,
        ok: payload.ok !== false,
        daemonOnline: payload.daemonOnline ?? true,
        availableProviders: payload.availableProviders ?? payload.providers ?? [],
      };
      setTestResult(normalized);

      // Refresh live status badges with freshly probed ORT runtime metadata.
      setRuntimeStatus((prev) => ({
        ...(prev ?? {}),
        runtimeReady:
          normalized.runtimeReady !== undefined ? normalized.runtimeReady : (prev?.runtimeReady ?? null),
        runtimeBackend:
          normalized.runtimeBackend !== undefined
            ? normalized.runtimeBackend
            : (prev?.runtimeBackend ?? null),
        ortVersion: normalized.ortVersion ?? prev?.ortVersion ?? null,
        pythonBin: normalized.pythonBin ?? prev?.pythonBin ?? null,
        availableProviders:
          normalized.availableProviders && normalized.availableProviders.length > 0
            ? normalized.availableProviders
            : prev?.availableProviders,
        providers:
          normalized.availableProviders && normalized.availableProviders.length > 0
            ? normalized.availableProviders
            : prev?.providers,
        vramUsedMb: normalized.vramUsedMb ?? prev?.vramUsedMb ?? null,
      }));

      const toast =
        normalized.ok && normalized.runtimeReady !== false
          ? isZh
            ? "GPU 与 ORT 推理自检完成"
            : "GPU & ORT smoke inference completed"
          : normalized.error || (isZh ? "推理自检存在异常" : "Smoke inference reported an issue");
      onFeedback?.(toast);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResult({ ok: false, daemonOnline: false, error: msg });
      onFeedback?.(msg);
    } finally {
      setTesting(false);
    }
  };

  const runtimeModelMap = useMemo(() => {
    const map = new Map<string, NeuralModelRuntimeItem>();
    for (const item of runtimeStatus?.models ?? []) {
      if (item && typeof item.id === "string") {
        map.set(item.id, item);
      }
    }
    return map;
  }, [runtimeStatus]);

  const detectedProviders = useMemo(() => {
    const rawList =
      testResult?.availableProviders?.length
        ? testResult.availableProviders
        : runtimeStatus?.availableProviders?.length
          ? runtimeStatus.availableProviders
          : (runtimeStatus?.providers ?? []);
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const p of rawList) {
      const tag = formatProviderTag(p);
      if (tag && !seen.has(tag)) {
        seen.add(tag);
        tags.push(tag);
      }
    }
    return tags;
  }, [runtimeStatus, testResult]);

  const enabledOnnxCount = useMemo(
    () => MODEL_ROSTER.filter((m) => config.models[m.id] !== false).length,
    [config.models],
  );

  const daemonOnline = runtimeStatus !== null || rustCoreStatus !== null;
  const ortVersion = testResult?.ortVersion ?? runtimeStatus?.ortVersion ?? null;
  const runtimeBackend = testResult?.runtimeBackend ?? runtimeStatus?.runtimeBackend ?? null;
  const runtimeReady =
    testResult?.runtimeReady !== undefined
      ? testResult.runtimeReady
      : (runtimeStatus?.runtimeReady ?? null);

  const inputCls =
    "w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none focus:ring-2 focus:ring-accent/15";
  const labelCls = "mb-1 block text-[11.5px] font-medium text-fg-secondary";
  const sectionCls = "rounded-xl border border-line bg-app/50 p-4";

  return (
    <div className="space-y-4">
      {/* 1. HEADER & MASTER SWITCH */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-[15px] font-semibold text-fg">
            <Cpu size={16} className="text-accent" />
            {isZh ? "本地 EDA 神经模型与 GPU 加速" : "Local EDA Neural Models & GPU"}
          </h3>
          <p className="mt-1 text-[12px] text-fg-subtle">
            {isZh
              ? "统一管理原理图与 PCB 神经先验推理、GPU ExecutionProvider 路由及显存守卫；确定性合法化器与 Rust ROUTE3D 始终保留最终否决权。"
              : "Manage local schematic & PCB neural priors, GPU ExecutionProvider selection, and VRAM admission guard. Deterministic legalizers and Rust ROUTE3D always keep final veto."}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          title={isZh ? "刷新运行状态" : "Refresh runtime status"}
          className="btn-press flex shrink-0 items-center gap-1.5 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
        >
          <RefreshCw size={12} className={cn(loading && "animate-spin")} />
          {isZh ? "刷新" : "Refresh"}
        </button>
      </div>

      {loadError && (
        <div className="flex items-center gap-2 rounded-xl border border-danger/35 bg-danger/10 px-3 py-2 text-[12px] text-danger">
          <AlertCircle size={14} className="shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      <section className={sectionCls}>
        <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-panel/70 px-3.5 py-2.5">
          <div>
            <div className="text-[13px] font-semibold text-fg">
              {isZh ? "启用本地 EDA 神经先验推理" : "Enable Local EDA Neural Prior Inference"}
            </div>
            <div className="mt-0.5 text-[11.5px] text-fg-subtle">
              {isZh
                ? "默认内置 onnxruntime-node (DirectML GPU / CPU) 开箱即用；关闭时 100% 回落确定性算法"
                : "Built-in onnxruntime-node (DirectML GPU / CPU) works out of the box; falls back 100% to deterministic algorithms when disabled"}
            </div>
          </div>
          <Switch
            checked={config.enabled}
            onChange={(next) => setConfig((prev) => ({ ...prev, enabled: next }))}
            label={isZh ? "启用本地 EDA 神经先验推理" : "Enable local EDA neural prior inference"}
          />
        </div>

        {/* Live Daemon ORT Runtime & Rust Sense Status Pills */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {/* ORT Runtime Pill */}
          <div className="inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-panel/80 px-2.5 py-1 text-[11.5px]">
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                !daemonOnline
                  ? "bg-fg-faint"
                  : runtimeReady === true
                    ? "bg-success"
                    : runtimeReady === false
                      ? "bg-danger"
                      : "bg-warning",
              )}
            />
            <span className="font-medium text-fg-secondary">
              {isZh ? "ORT 运行时" : "ORT Runtime"}:
            </span>
            <span className="font-mono text-fg">
              {!daemonOnline
                ? isZh
                  ? "守护进程离线"
                  : "Daemon offline"
                : ortVersion
                  ? `v${ortVersion.replace(/^v/i, "")}`
                  : runtimeReady === true
                    ? isZh
                      ? "已就绪"
                      : "Ready"
                    : runtimeReady === false
                      ? isZh
                        ? "未就绪"
                        : "Unavailable"
                      : isZh
                        ? "内置待命"
                        : "Built-in standby"}
            </span>
            {daemonOnline && runtimeBackend && (
              <span className="rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10.5px] font-medium text-accent">
                {runtimeBackend === "builtin-node"
                  ? isZh
                    ? "内置免 Python"
                    : "Built-in · No Python"
                  : "Python"}
              </span>
            )}
            {detectedProviders.length > 0 && (
              <span className="ml-1 inline-flex items-center gap-1">
                {detectedProviders.map((prov) => (
                  <span
                    key={prov}
                    className={cn(
                      "rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-medium",
                      prov === "CUDA" || prov === "DirectML"
                        ? "border-success/35 bg-success/15 text-success"
                        : "border-line-strong bg-raised text-fg-secondary",
                    )}
                  >
                    {prov}
                  </span>
                ))}
              </span>
            )}
          </div>

          {/* Sense Rust Embedded Resident Badge */}
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-accent/30 bg-accent/10 px-2.5 py-1 text-[11.5px] text-accent">
            <Zap size={12} className="shrink-0" />
            <span className="font-semibold">Sense</span>
            <span className="text-fg-secondary">·</span>
            <span className="font-mono text-[11px]">
              {isZh ? "2.4ms · 纯 Rust 免 GPU" : "2.4ms · Pure Rust, No GPU"}
            </span>
            {rustCoreStatus?.available && (
              <span className="rounded bg-success/15 px-1.5 py-0.2 text-[10px] font-medium text-success">
                {isZh ? "在线" : "Live"}
              </span>
            )}
          </div>
        </div>
      </section>

      {/* 2. GPU ACCELERATION & RESOURCE GUARD FORM */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
            <Activity size={15} />
          </span>
          <div>
            <div className="text-[13px] font-semibold text-fg">
              {isZh ? "GPU 加速与资源守卫配置" : "GPU Acceleration & Resource Guard"}
            </div>
            <div className="text-[11.5px] text-fg-muted">
              {isZh
                ? "选择推理后端设备、显存准入上限与空闲自动释放策略"
                : "Configure ExecutionProvider preference, VRAM admission guardrails, and idle unload"}
            </div>
          </div>
        </div>

        {/* Execution Device Selector */}
        <div className="mb-3.5">
          <label className={labelCls}>
            {isZh ? "执行后端 (Execution Device)" : "Execution Device"}
          </label>
          <div
            role="radiogroup"
            aria-label={isZh ? "执行后端选择" : "Execution device selection"}
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            {DEVICE_OPTIONS.map((opt) => {
              const active = config.device === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setConfig((prev) => ({ ...prev, device: opt.id }))}
                  className={cn(
                    "btn-press flex items-start justify-between gap-2 rounded-xl border px-3 py-2 text-left transition",
                    active
                      ? "border-accent bg-accent/[0.12] text-fg shadow-xs"
                      : "border-line-strong/75 bg-panel/65 text-fg-secondary hover:bg-raised/60 hover:text-fg",
                  )}
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-fg">
                      {isZh ? opt.labelZh : opt.labelEn}
                    </div>
                    <div className="mt-0.5 text-[11px] text-fg-subtle">
                      {isZh ? opt.descZh : opt.descEn}
                    </div>
                  </div>
                  {active && <Check size={14} className="mt-0.5 shrink-0 text-accent" />}
                </button>
              );
            })}
          </div>
        </div>

        {/* VRAM & Idle Numeric Inputs */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="neural-vram-warn" className={labelCls}>
              {isZh ? "显存告警阈值 (GB)" : "VRAM Warn (GB)"}
            </label>
            <input
              id="neural-vram-warn"
              type="number"
              min={2}
              max={64}
              step={0.5}
              value={config.vramWarnGb}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (!Number.isFinite(n)) return;
                setConfig((prev) => ({
                  ...prev,
                  vramWarnGb: n,
                  vramHardLimitGb: Math.max(prev.vramHardLimitGb, n),
                }));
              }}
              className={cn(inputCls, "font-mono")}
            />
            <div className="mt-1 text-[10.5px] text-fg-faint">
              {isZh ? "范围 2 ~ 64 GB（默认 12）" : "Range 2–64 GB (default 12)"}
            </div>
          </div>

          <div>
            <label htmlFor="neural-vram-hard" className={labelCls}>
              {isZh ? "显存硬上限 (GB)" : "VRAM Hard Limit (GB)"}
            </label>
            <input
              id="neural-vram-hard"
              type="number"
              min={config.vramWarnGb}
              max={64}
              step={0.5}
              value={config.vramHardLimitGb}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (!Number.isFinite(n)) return;
                setConfig((prev) => ({ ...prev, vramHardLimitGb: n }));
              }}
              className={cn(inputCls, "font-mono")}
            />
            <div className="mt-1 text-[10.5px] text-fg-faint">
              {isZh
                ? `不低于告警阈值 ~ 64 GB（默认 13.5）`
                : `Min warn threshold – 64 GB (default 13.5)`}
            </div>
          </div>

          <div>
            <label htmlFor="neural-idle-unload" className={labelCls}>
              {isZh ? "空闲自动卸显存 (秒)" : "Idle VRAM Unload (sec)"}
            </label>
            <input
              id="neural-idle-unload"
              type="number"
              min={10}
              max={600}
              step={5}
              value={config.idleUnloadSec}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (!Number.isFinite(n)) return;
                setConfig((prev) => ({ ...prev, idleUnloadSec: Math.round(n) }));
              }}
              className={cn(inputCls, "font-mono")}
            />
            <div className="mt-1 text-[10.5px] text-fg-faint">
              {isZh ? "范围 10 ~ 600 秒（默认 60）" : "Range 10–600s (default 60)"}
            </div>
          </div>
        </div>

        {/* Optional Python ORT Interpreter Path */}
        <div className="mt-3">
          <label htmlFor="neural-python-bin" className={labelCls}>
            {isZh
              ? "Python ORT 解释器路径（可选 · 仅 NVIDIA CUDA 加速需要）"
              : "Python ORT Interpreter Path (optional · NVIDIA CUDA only)"}
          </label>
          <input
            id="neural-python-bin"
            type="text"
            value={config.pythonBin ?? ""}
            onChange={(e) => setConfig((prev) => ({ ...prev, pythonBin: e.target.value }))}
            placeholder={
              isZh
                ? "留空即用内置 onnxruntime-node (DirectML GPU / CPU)，无需安装 Python"
                : "Leave blank to use built-in onnxruntime-node (DirectML GPU / CPU), no Python required"
            }
            className={cn(inputCls, "font-mono")}
          />
          {runtimeBackend === "builtin-node" ? (
            <div className="mt-1 truncate font-mono text-[10.5px] text-fg-faint">
              {isZh ? "当前生效运行时：" : "Active runtime: "}
              <span className="text-fg-subtle">
                {isZh ? "内置 onnxruntime-node（无需 Python）" : "Built-in onnxruntime-node (no Python)"}
              </span>
            </div>
          ) : runtimeStatus?.pythonBin ? (
            <div className="mt-1 truncate font-mono text-[10.5px] text-fg-faint">
              {isZh ? "当前生效解释器：" : "Active interpreter: "}
              <span className="text-fg-subtle">{runtimeStatus.pythonBin}</span>
            </div>
          ) : null}
        </div>

        {/* Action Buttons */}
        <div className="mt-4 flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={saving}
            className="btn-press flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 text-[12.5px] font-medium text-primary-fg shadow-xs transition hover:bg-primary-hover disabled:opacity-55"
          >
            {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13.5} />}
            {saving
              ? isZh
                ? "保存并热重载中..."
                : "Saving & reloading..."
              : isZh
                ? "保存并热重载"
                : "Save & Hot-Reload"}
          </button>

          <button
            type="button"
            onClick={() => void handleTest()}
            disabled={testing}
            className="btn-press flex items-center gap-1.5 rounded-xl border border-line-strong/80 bg-panel px-3.5 py-1.5 text-[12.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-55"
          >
            {testing ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            {testing
              ? isZh
                ? "正在检测 GPU 与推理自检..."
                : "Probing GPU & running smoke test..."
              : isZh
                ? "检测 GPU 与推理自检"
                : "Detect GPU & Smoke Test"}
          </button>

          {saveBanner && (
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px]",
                saveBanner.ok
                  ? "bg-success/15 text-success"
                  : "bg-danger/15 text-danger",
              )}
            >
              {saveBanner.ok ? <CheckCircle2 size={12} /> : <AlertCircle size={12} />}
              {saveBanner.text}
            </span>
          )}
        </div>

        {/* Live Test Result Box */}
        {testResult && (
          <div
            data-testid="neural-test-result"
            className={cn(
              "mt-3.5 rounded-xl border p-3 text-[12px]",
              !testResult.ok || testResult.runtimeReady === false
                ? "border-danger/35 bg-danger/10 text-fg"
                : testResult.hint
                  ? "border-warning/40 bg-warning/10 text-fg"
                  : "border-success/35 bg-success/10 text-fg",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold">
                {!testResult.ok || testResult.runtimeReady === false ? (
                  <AlertCircle size={14} className="text-danger" />
                ) : testResult.hint ? (
                  <AlertTriangle size={14} className="text-warning" />
                ) : (
                  <CheckCircle2 size={14} className="text-success" />
                )}
                <span>
                  {isZh ? "GPU 与推理自检结果" : "GPU & Smoke Inference Result"}
                </span>
              </div>
              <span
                className={cn(
                  "rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-medium",
                  testResult.runtimeReady === true
                    ? "bg-success/20 text-success"
                    : testResult.runtimeReady === false
                      ? "bg-danger/20 text-danger"
                      : "bg-raised text-fg-secondary",
                )}
              >
                runtimeReady: {String(testResult.runtimeReady ?? testResult.ok)}
              </span>
            </div>

            {testResult.error && (
              <div className="mt-2 rounded-lg bg-danger/15 px-2.5 py-1.5 font-mono text-[11.5px] text-danger">
                {testResult.error}
              </div>
            )}

            <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-lg border border-line/70 bg-panel/80 px-2.5 py-1.5">
                <div className="text-[10.5px] text-fg-faint">ORT Version</div>
                <div className="mt-0.5 font-mono text-[12px] font-medium text-fg">
                  {testResult.ortVersion || "--"}
                </div>
              </div>

              <div className="rounded-lg border border-line/70 bg-panel/80 px-2.5 py-1.5">
                <div className="text-[10.5px] text-fg-faint">
                  {isZh ? "显存占用" : "VRAM Used"}
                </div>
                <div className="mt-0.5 font-mono text-[12px] font-medium text-fg">
                  {typeof testResult.vramUsedMb === "number"
                    ? `${Math.round(testResult.vramUsedMb)} MB`
                    : "--"}
                </div>
              </div>

              <div className="rounded-lg border border-line/70 bg-panel/80 px-2.5 py-1.5">
                <div className="text-[10.5px] text-fg-faint">
                  {isZh ? "冒烟推理后端" : "Smoke Provider"}
                </div>
                <div className="mt-0.5 font-mono text-[12px] font-medium text-fg">
                  {testResult.smokeInfer?.providerUsed
                    ? formatProviderTag(testResult.smokeInfer.providerUsed)
                    : "--"}
                </div>
              </div>

              <div className="rounded-lg border border-line/70 bg-panel/80 px-2.5 py-1.5">
                <div className="text-[10.5px] text-fg-faint">
                  {isZh ? "冒烟推理耗时" : "Smoke Latency"}
                </div>
                <div className="mt-0.5 font-mono text-[12px] font-medium text-fg">
                  {typeof testResult.smokeInfer?.latencyMs === "number"
                    ? `${testResult.smokeInfer.latencyMs.toFixed(1)} ms`
                    : "--"}
                </div>
              </div>
            </div>

            {(testResult.availableProviders?.length ?? 0) > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-fg-muted">
                  {isZh ? "可用 ExecutionProviders：" : "Available ExecutionProviders:"}
                </span>
                {testResult.availableProviders!.map((ep) => (
                  <span
                    key={ep}
                    className="rounded-md border border-line-strong bg-panel px-1.5 py-0.5 font-mono text-[10.5px] text-fg-secondary"
                  >
                    {ep}
                  </span>
                ))}
              </div>
            )}

            {testResult.hint && (
              <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/15 px-2.5 py-2 text-[11.5px] text-warning">
                <Info size={13} className="mt-0.5 shrink-0" />
                <span className="leading-relaxed">{testResult.hint}</span>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 3. 6-MODEL ROSTER & PER-MODEL TOGGLE TABLE */}
      <section className={sectionCls}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-success/15 text-success">
              <Sparkles size={15} />
            </span>
            <div>
              <div className="text-[13px] font-semibold text-fg">
                {isZh ? "6 模型花名册与单模型开关" : "6-Model Roster & Per-Model Controls"}
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "包含 1 个 Rust 内嵌常驻模型（Sense）与 7 个 ONNX 权重条目"
                  : "1 always-on embedded Rust model (Sense) + 7 toggleable ONNX weight entries"}
              </div>
            </div>
          </div>
          <span className="rounded-full border border-line-strong bg-panel px-2.5 py-0.5 font-mono text-[11px] text-fg-secondary">
            {isZh
              ? `ONNX 已启用 ${enabledOnnxCount} / ${MODEL_ROSTER.length}`
              : `ONNX ${enabledOnnxCount} / ${MODEL_ROSTER.length} enabled`}
          </span>
        </div>

        <div className="space-y-2">
          {/* Pinned Always-On Rust Sense Card */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent/30 bg-panel/80 px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "Sense 识图" : "Sense"}
                </span>
                <span className="rounded border border-accent/35 bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-accent">
                  Rust Native
                </span>
                <span className="rounded border border-line-strong bg-raised px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
                  2.4ms
                </span>
                {rustCoreStatus ? (
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium",
                      rustCoreStatus.gnnModelAvailable || rustCoreStatus.available
                        ? "bg-success/15 text-success"
                        : "bg-warning/15 text-warning",
                    )}
                  >
                    <HardDrive size={10} />
                    {rustCoreStatus.gnnModelAvailable || rustCoreStatus.available
                      ? isZh
                        ? "内置就绪"
                        : "Embedded Ready"
                      : isZh
                        ? "Rust 二进制未就绪"
                        : "Rust core missing"}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                    {isZh ? "纯 Rust 内嵌" : "Pure Rust Embedded"}
                  </span>
                )}
              </div>
              <div className="mt-1 text-[11.5px] text-fg-subtle">
                {isZh
                  ? "识图 GNN · 纯 Rust 内嵌 · 常驻开启（零 GPU 依赖，负责子电路拓扑识别与去耦锚点定位）"
                  : "Topology Sense GNN · Pure Rust embedded · Always on (zero GPU dependency, subcircuit & decoupling sensing)"}
              </div>
            </div>
            <span className="shrink-0 rounded-full border border-success/35 bg-success/15 px-2.5 py-0.5 text-[11px] font-medium text-success">
              {isZh ? "常驻开启" : "Always On"}
            </span>
          </div>

          {/* 7 Toggleable ONNX Manifest Entries */}
          {MODEL_ROSTER.map((item) => {
            const live = runtimeModelMap.get(item.id);
            const enabled = config.models[item.id] !== false;
            const version = live?.version || item.defaultVersion;
            const sizeBytes =
              live?.bytes ?? parseBytesFromFingerprint(live?.fileFingerprint) ?? item.defaultBytes;
            const exists = live?.exists;
            const shaVerified = live?.shaVerified;

            return (
              <div
                key={item.id}
                className={cn(
                  "flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition",
                  !config.enabled
                    ? "border-line/70 bg-panel/45 opacity-75"
                    : enabled
                      ? "border-line-strong/80 bg-panel/80"
                      : "border-line bg-panel/50 opacity-80",
                )}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[13px] font-semibold text-fg">
                      {isZh ? item.titleZh : item.titleEn}
                    </span>
                    <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10.5px] text-fg-secondary">
                      {item.id}
                    </code>
                    <span className="rounded border border-line bg-app/70 px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                      {item.stageTag}
                    </span>
                    <span className="rounded border border-line bg-app/70 px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
                      {version}
                    </span>
                    <span className="rounded border border-line bg-app/70 px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
                      {formatSizeMb(sizeBytes)}
                    </span>
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px]">
                    <span className="text-fg-subtle">{isZh ? item.descZh : item.descEn}</span>

                    {/* File Existence Badge */}
                    {exists === true ? (
                      <span className="inline-flex items-center gap-1 rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] font-medium text-success">
                        <HardDrive size={10} />
                        {isZh ? "权重存在" : "Weight Present"}
                      </span>
                    ) : exists === false ? (
                      <span className="inline-flex items-center gap-1 rounded bg-danger/15 px-1.5 py-0.5 text-[10.5px] font-medium text-danger">
                        <AlertCircle size={10} />
                        {isZh ? "权重缺失" : "Missing"}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                        <HardDrive size={10} />
                        {isZh ? "待检测" : "Unchecked"}
                      </span>
                    )}

                    {/* SHA Verification Status Badge */}
                    {shaVerified === true ? (
                      <span className="inline-flex items-center gap-1 rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] font-medium text-success">
                        <ShieldCheck size={10} />
                        {isZh ? "SHA 已校验" : "SHA Verified"}
                      </span>
                    ) : shaVerified === false ? (
                      <span className="inline-flex items-center gap-1 rounded bg-danger/15 px-1.5 py-0.5 text-[10.5px] font-medium text-danger">
                        <ShieldX size={10} />
                        {isZh ? "SHA 不匹配" : "SHA Mismatch"}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded bg-raised px-1.5 py-0.5 text-[10.5px] text-fg-muted">
                        <ShieldCheck size={10} />
                        {isZh ? "SHA 首次加载校验" : "SHA on load"}
                      </span>
                    )}
                  </div>
                </div>

                <Switch
                  checked={enabled}
                  onChange={(next) =>
                    setConfig((prev) => ({
                      ...prev,
                      models: {
                        ...prev.models,
                        [item.id]: next,
                      },
                    }))
                  }
                  label={`${isZh ? "切换" : "Toggle"} ${item.id}`}
                />
              </div>
            );
          })}
        </div>
      </section>

      {configPath && (
        <div className="text-[11px] text-fg-faint">
          {isZh ? "配置文件：" : "Config file: "}
          <code className="font-mono text-fg-subtle">{configPath}</code>
        </div>
      )}
    </div>
  );
}
