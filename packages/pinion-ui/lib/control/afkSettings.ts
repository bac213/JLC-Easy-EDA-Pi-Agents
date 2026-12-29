import { eq } from "drizzle-orm";
import { settings as settingsTable } from "@/lib/db/schema";
import type { getDb } from "@/lib/db";
import {
  DEFAULT_ASK_USER_AFK_SETTINGS,
  sanitizeAskUserAfkSettings,
  type AskUserAfkSettings,
} from "@/lib/ask-user-afk";

type PinionDb = Awaited<ReturnType<typeof getDb>>;

export const ASK_USER_AFK_SETTINGS_KEY = "ask_user_afk";

export function readAskUserAfkSettings(db: PinionDb): AskUserAfkSettings {
  try {
    const row = db
      .select()
      .from(settingsTable)
      .where(eq(settingsTable.key, ASK_USER_AFK_SETTINGS_KEY))
      .get();
    if (!row?.value) return { ...DEFAULT_ASK_USER_AFK_SETTINGS };
    return sanitizeAskUserAfkSettings(JSON.parse(row.value));
  } catch {
    return { ...DEFAULT_ASK_USER_AFK_SETTINGS };
  }
}

export function writeAskUserAfkSettings(
  db: PinionDb,
  patch: Partial<AskUserAfkSettings> | unknown,
): AskUserAfkSettings {
  const current = readAskUserAfkSettings(db);
  const raw =
    patch && typeof patch === "object" && !Array.isArray(patch)
      ? { ...current, ...(patch as Record<string, unknown>) }
      : current;
  const next = sanitizeAskUserAfkSettings(raw, current);
  const existing = db
    .select({ key: settingsTable.key })
    .from(settingsTable)
    .where(eq(settingsTable.key, ASK_USER_AFK_SETTINGS_KEY))
    .get();
  const payload = JSON.stringify({
    enabled: next.enabled,
    timeoutSec: next.timeoutSec,
    updatedAt: Date.now(),
  });
  if (existing) {
    db.update(settingsTable)
      .set({ value: payload })
      .where(eq(settingsTable.key, ASK_USER_AFK_SETTINGS_KEY))
      .run();
  } else {
    db.insert(settingsTable)
      .values({ key: ASK_USER_AFK_SETTINGS_KEY, value: payload })
      .run();
  }
  return next;
}
