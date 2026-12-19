import { fail, mapControlError, ok, readJson } from "@/lib/api";
import {
  readNeuralToolsConfig,
  writeNeuralToolsConfig,
} from "@/lib/eda/neural-config";
import { resolveControlSecret } from "@/lib/pi/identityClient";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATUS_TIMEOUT_MS = 3_000;
const RELOAD_TIMEOUT_MS = 5_000;
const TEST_TIMEOUT_MS = 30_000;

function getDaemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

function buildDaemonHeaders(withJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {
    "x-eda-caller": "human_ui",
  };
  const secret = resolveControlSecret();
  if (secret) {
    headers["x-eda-control-secret"] = secret;
  }
  if (withJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function fetchDaemonGet(
  endpoint: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`${getDaemonUrl()}${endpoint}`, {
      method: "GET",
      headers: buildDaemonHeaders(false),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const parsed = (await res.json().catch(() => null)) as unknown;
    return asPlainObject(parsed);
  } catch {
    return null;
  }
}

async function triggerDaemonReload(): Promise<{
  reloaded: boolean;
  runtimeStatus: Record<string, unknown> | null;
}> {
  try {
    const res = await fetch(`${getDaemonUrl()}/api/eda/neural/reload`, {
      method: "POST",
      headers: buildDaemonHeaders(true),
      body: JSON.stringify({}),
      cache: "no-store",
      signal: AbortSignal.timeout(RELOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { reloaded: false, runtimeStatus: null };
    }
    const data = asPlainObject((await res.json().catch(() => null)) as unknown);
    if (data && data.ok === false) {
      return { reloaded: false, runtimeStatus: null };
    }

    let runtimeStatus: Record<string, unknown> | null = null;
    if (data) {
      const nested = asPlainObject(data.runtimeStatus) ?? asPlainObject(data.status);
      if (nested) {
        runtimeStatus = nested;
      } else if ("models" in data || "providers" in data || "runtimeReady" in data) {
        runtimeStatus = data;
      }
    }
    if (!runtimeStatus) {
      runtimeStatus = await fetchDaemonGet("/api/eda/neural/status", STATUS_TIMEOUT_MS);
    }
    return { reloaded: true, runtimeStatus };
  } catch {
    return { reloaded: false, runtimeStatus: null };
  }
}

export async function GET() {
  try {
    const { config, configPath } = readNeuralToolsConfig();
    const [runtimeStatus, rustCoreStatus] = await Promise.all([
      fetchDaemonGet("/api/eda/neural/status", STATUS_TIMEOUT_MS),
      fetchDaemonGet("/api/eda/pcb/rust-core/status", STATUS_TIMEOUT_MS),
    ]);
    return ok({
      config,
      runtimeStatus,
      rustCoreStatus,
      configPath,
    });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<Record<string, unknown>>(req);
    const { config, configPath } = writeNeuralToolsConfig(body);
    const { reloaded, runtimeStatus } = await triggerDaemonReload();
    return ok({
      config,
      reloaded,
      runtimeStatus,
      configPath,
    });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{ action?: unknown; modelId?: unknown }>(req);
    const action = typeof body.action === "string" ? body.action.trim() : "";

    if (action !== "test") {
      return fail(`Unsupported neural settings action: ${action || "(empty)"}`, 400);
    }

    const modelId =
      typeof body.modelId === "string" && body.modelId.trim() ? body.modelId.trim() : undefined;

    const baseUrl = getDaemonUrl();
    try {
      const res = await fetch(`${baseUrl}/api/eda/neural/test`, {
        method: "POST",
        headers: buildDaemonHeaders(true),
        body: JSON.stringify(modelId ? { modelId } : {}),
        cache: "no-store",
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      const parsed = asPlainObject((await res.json().catch(() => null)) as unknown);
      if (!res.ok) {
        const errMsg =
          typeof parsed?.error === "string" && parsed.error.trim()
            ? parsed.error.trim()
            : `Daemon returned HTTP ${res.status}`;
        return fail(errMsg, res.status >= 400 ? res.status : 502, {
          daemonOnline: true,
          ...(parsed ? { data: parsed } : {}),
        });
      }
      return ok({
        ...(parsed ?? { ok: true }),
        daemonOnline: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return fail(`Daemon unreachable (${baseUrl}): ${msg}`, 503, {
        daemonOnline: false,
      });
    }
  } catch (err) {
    return mapControlError(err);
  }
}
