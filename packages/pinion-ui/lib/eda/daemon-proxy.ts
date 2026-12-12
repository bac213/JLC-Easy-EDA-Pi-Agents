/**
 * Server-only proxy helpers for the `agent-daemon` M1 migration API.
 *
 * The browser never talks to the daemon directly: Pinion is served from a
 * different origin and the daemon has no CORS story, so every call goes
 * through a route under `app/api/eda/*`. These helpers keep those routes thin
 * — same base URL, same timeout, same offline shape as
 * `app/api/eda/projects/route.ts`.
 */
import { NextResponse } from "next/server";

export const DAEMON_BASE =
  (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");

const PROXY_TIMEOUT_MS = 30_000;

/** Daemon-side URL for a path that already starts with `/api/eda`. */
export function daemonUrl(path: string): string {
  return `${DAEMON_BASE}${path}`;
}

/**
 * Forward one request to the daemon and relay its JSON body + status.
 * Network failures resolve to `fallback` so a stopped daemon never turns into
 * a modal-level crash.
 */
export async function proxyJson(
  path: string,
  init: RequestInit,
  fallback: unknown,
  timeoutMs = PROXY_TIMEOUT_MS,
): Promise<NextResponse> {
  try {
    const res = await fetch(daemonUrl(path), {
      ...init,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      // Relay the daemon's own error payload; keep the status so the UI can
      // tell "bad request" from "daemon down".
      return NextResponse.json(
        data ?? { ok: false, daemonOnline: true, error: `daemon responded ${res.status}` },
        { status: res.status },
      );
    }
    return NextResponse.json(data ?? { ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ...(fallback as object), error: message });
  }
}

/** Body for a JSON POST/DELETE to the daemon. */
export function jsonInit(method: "POST" | "DELETE", payload?: unknown): RequestInit {
  if (payload === undefined) return { method };
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  };
}
