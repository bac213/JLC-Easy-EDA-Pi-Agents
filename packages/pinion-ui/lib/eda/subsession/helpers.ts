import fs from "node:fs/promises";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { settings as settingsTable } from "@/lib/db/schema";
import { normalizePcbRole, type PcbSessionRole } from "@/lib/control/types";
import type {
  ClosedSubsessionRecord,
  SubsessionDispatchRole,
} from "@/lib/eda/subsession/types";

export const CLOSED_SUBSESSIONS_SETTINGS_KEY = "eda_closed_subsessions_v1";
export const SELECTION_ACTIVE_STATUSES = new Set(["selecting", "waiting_user", "selection_review"]);
export const LOCKED_OR_LATER = new Set(["selection_locked", "scripting", "completed"]);

declare global {
  var __pinionScriptDispatchInFlight: Map<string, string> | undefined;
  var __pinionSelectionDispatchInFlight: Map<string, string> | undefined;
}

export function normCwdPath(p: string): string {
  const clean = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

export function handoffInFlightMap(): Map<string, boolean> {
  const g = globalThis as typeof globalThis & {
    __pinionPcbHandoffInFlight?: Map<string, boolean>;
  };
  if (!g.__pinionPcbHandoffInFlight) {
    g.__pinionPcbHandoffInFlight = new Map();
  }
  return g.__pinionPcbHandoffInFlight;
}

export function scriptDispatchLockMap(): Map<string, string> {
  if (!globalThis.__pinionScriptDispatchInFlight) {
    globalThis.__pinionScriptDispatchInFlight = new Map();
  }
  return globalThis.__pinionScriptDispatchInFlight;
}

export function selectionDispatchLockMap(): Map<string, string> {
  if (!globalThis.__pinionSelectionDispatchInFlight) {
    globalThis.__pinionSelectionDispatchInFlight = new Map();
  }
  return globalThis.__pinionSelectionDispatchInFlight;
}

export function readClosedSubsessions(
  db: Awaited<ReturnType<typeof getDb>>,
): Record<string, ClosedSubsessionRecord> {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, CLOSED_SUBSESSIONS_SETTINGS_KEY))
    .get();
  if (!row?.value) return {};
  try {
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, ClosedSubsessionRecord>;
  } catch {
    return {};
  }
}

export function writeClosedSubsessions(
  db: Awaited<ReturnType<typeof getDb>>,
  map: Record<string, ClosedSubsessionRecord>,
): void {
  const entries = Object.entries(map);
  const pruned =
    entries.length > 500
      ? Object.fromEntries(
          entries
            .sort(([, a], [, b]) => (b.closedAt || "").localeCompare(a.closedAt || ""))
            .slice(0, 500),
        )
      : map;
  const value = JSON.stringify(pruned);
  db.insert(settingsTable)
    .values({ key: CLOSED_SUBSESSIONS_SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
}

export function isPcbSubsessionRole(role: SubsessionDispatchRole): role is PcbSessionRole {
  return (
    role === "pcb_handoff" ||
    role === "pcb_floorplan" ||
    role === "pcb_layout" ||
    role === "pcb_review" ||
    role === "pcb_silkscreen"
  );
}

export function normalizeDispatchRole(raw?: string | null): SubsessionDispatchRole {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "library") return "library";
  if (clean === "script") return "script";
  if (clean === "audit") return "audit";
  const pcb = normalizePcbRole(clean);
  if (pcb) return pcb;
  return "selection";
}

export async function countFileLinesSafe(filePath?: string | null): Promise<number | undefined> {
  if (!filePath?.trim()) return undefined;
  try {
    const content = await fs.readFile(filePath, "utf8");
    if (!content) return 0;
    return content.split(/\r?\n/).length;
  } catch {
    return undefined;
  }
}

export function extractLastAssistantExcerpt(messages: unknown[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role !== "assistant") continue;
    let text = "";
    if (typeof m.content === "string") {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      text = m.content
        .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === "object"))
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("\n");
    }
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean) {
      return clean.length > 260 ? `${clean.slice(0, 257)}...` : clean;
    }
  }
  return null;
}
