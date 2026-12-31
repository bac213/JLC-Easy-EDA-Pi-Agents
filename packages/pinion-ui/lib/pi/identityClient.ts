import fs from "node:fs";
import path from "node:path";

const DEFAULT_DAEMON_URL = "http://127.0.0.1:49620";
const DEFAULT_REGISTER_TIMEOUT_MS = 2500;
const DEFAULT_REVOKE_TIMEOUT_MS = 2000;

function resolveDefaultPiHome(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function resolveDaemonBaseUrl(daemonUrl?: string): string {
  return (daemonUrl?.trim() || process.env.EDA_DAEMON_URL?.trim() || DEFAULT_DAEMON_URL).replace(
    /\/+$/,
    "",
  );
}

/**
 * Resolve the shared control-plane secret used exclusively by Pinion UI
 * (never exposed to Pi agent subprocesses) to register/revoke signed agent
 * identities with `agent-daemon`.
 */
export function resolveControlSecret(piHome?: string): string | null {
  const envSecret = process.env.EDA_CONTROL_SECRET?.trim();
  if (envSecret) return envSecret;

  const homeDir = piHome?.trim() || resolveDefaultPiHome();
  try {
    const secretPath = path.join(/*turbopackIgnore: true*/ homeDir, ".control-secret");
    if (!fs.existsSync(secretPath)) return null;
    const content = fs.readFileSync(secretPath, "utf8").trim();
    return content || null;
  } catch {
    return null;
  }
}

export interface RegisterAgentIdentityInput {
  daemonUrl?: string;
  piHome?: string;
  sessionId: string;
  role: string;
  cwd?: string;
  targetPage?: string;
  moduleId?: string;
  reworkRefs?: string[];
  dispatchEpoch?: number;
  timeoutMs?: number;
}

export interface RegisterAgentIdentityResult {
  ok: boolean;
  identityToken?: string;
  error?: string;
}

/**
 * Register a Pi agent session identity with `agent-daemon` and obtain a signed
 * identity token for `EDA_IDENTITY_TOKEN`. Degrades gracefully when the control
 * secret is absent or the daemon is offline so session startup never crashes.
 */
export async function registerAgentIdentity(
  input: RegisterAgentIdentityInput,
): Promise<RegisterAgentIdentityResult> {
  const sessionId = input.sessionId?.trim() || "";
  if (!sessionId) {
    return { ok: false, error: "missing sessionId" };
  }

  const controlSecret = resolveControlSecret(input.piHome);
  if (!controlSecret) {
    return { ok: false, error: "control secret unavailable" };
  }

  const baseUrl = resolveDaemonBaseUrl(input.daemonUrl);
  const timeoutMs =
    typeof input.timeoutMs === "number" && input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_REGISTER_TIMEOUT_MS;

  const payload: Record<string, unknown> = {
    sessionId,
    role: input.role,
  };
  if (input.cwd?.trim()) payload.cwd = input.cwd.trim();
  if (input.targetPage?.trim()) payload.targetPage = input.targetPage.trim();
  if (input.moduleId?.trim()) payload.moduleId = input.moduleId.trim();
  if (Array.isArray(input.reworkRefs) && input.reworkRefs.length > 0) {
    payload.reworkRefs = input.reworkRefs.map((s) => String(s ?? "").trim()).filter(Boolean);
  }
  if (
    typeof input.dispatchEpoch === "number" &&
    Number.isFinite(input.dispatchEpoch) &&
    input.dispatchEpoch > 0
  ) {
    payload.dispatchEpoch = Math.floor(input.dispatchEpoch);
  }

  try {
    const res = await fetch(`${baseUrl}/api/agent/identity/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-eda-control-secret": controlSecret,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let data: Record<string, unknown> = {};
    try {
      const parsed = (await res.json()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      /* non-JSON body */
    }

    if (!res.ok) {
      const errMsg =
        typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : `HTTP ${res.status}`;
      return { ok: false, error: errMsg };
    }

    const tokenCandidates = [data.identityToken, data.identity_token, data.token];
    const identityToken =
      tokenCandidates.find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim() ??
      "";
    if (!identityToken) {
      return { ok: false, error: "daemon response missing identityToken" };
    }

    return { ok: true, identityToken };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface RevokeAgentIdentityInput {
  daemonUrl?: string;
  piHome?: string;
  sessionId: string;
  timeoutMs?: number;
}

/**
 * Best-effort revocation of a Pi session's signed identity token when the
 * subprocess is stopped, reaped, or destroyed. Never throws.
 */
export async function revokeAgentIdentity(input: RevokeAgentIdentityInput): Promise<boolean> {
  const sessionId = input.sessionId?.trim() || "";
  if (!sessionId) return false;

  const controlSecret = resolveControlSecret(input.piHome);
  if (!controlSecret) return false;

  const baseUrl = resolveDaemonBaseUrl(input.daemonUrl);
  const timeoutMs =
    typeof input.timeoutMs === "number" && input.timeoutMs > 0
      ? input.timeoutMs
      : DEFAULT_REVOKE_TIMEOUT_MS;

  try {
    const res = await fetch(`${baseUrl}/api/agent/identity/revoke`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-eda-control-secret": controlSecret,
      },
      body: JSON.stringify({ sessionId }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}
