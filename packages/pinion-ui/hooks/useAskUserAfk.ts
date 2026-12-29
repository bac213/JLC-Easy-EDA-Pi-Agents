"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  DEFAULT_ASK_USER_AFK_SETTINGS,
  sanitizeAskUserAfkSettings,
  type AskUserAfkSettings,
} from "@/lib/ask-user-afk";
import { pinion } from "@/lib/client/pinion";

const AFK_EVENT = "pinion:ask-user-afk-settings";

let currentSnapshot: AskUserAfkSettings = { ...DEFAULT_ASK_USER_AFK_SETTINGS };
let hydrated = false;
let hydrating: Promise<void> | null = null;

function notifySubscribers(next: AskUserAfkSettings): void {
  currentSnapshot = next;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(AFK_EVENT, { detail: next }));
  }
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<AskUserAfkSettings>).detail;
    if (detail) {
      currentSnapshot = sanitizeAskUserAfkSettings(detail, currentSnapshot);
    }
    onChange();
  };
  window.addEventListener(AFK_EVENT, handler);
  return () => {
    window.removeEventListener(AFK_EVENT, handler);
  };
}

function getSnapshot(): AskUserAfkSettings {
  return currentSnapshot;
}

const SERVER_SNAPSHOT: AskUserAfkSettings = DEFAULT_ASK_USER_AFK_SETTINGS;
function getServerSnapshot(): AskUserAfkSettings {
  return SERVER_SNAPSHOT;
}

export async function refreshAskUserAfkSettings(): Promise<AskUserAfkSettings> {
  if (!hydrating) {
    hydrating = pinion.settings
      .getAfk()
      .then((res) => {
        hydrated = true;
        notifySubscribers(sanitizeAskUserAfkSettings(res));
      })
      .catch(() => {
        /* ignore offline / test environment errors */
      })
      .finally(() => {
        hydrating = null;
      });
  }
  await hydrating;
  return currentSnapshot;
}

export async function updateAskUserAfkSettings(
  patch: Partial<AskUserAfkSettings>,
): Promise<AskUserAfkSettings> {
  const optimistic = sanitizeAskUserAfkSettings(
    { ...currentSnapshot, ...patch },
    currentSnapshot,
  );
  notifySubscribers(optimistic);
  try {
    const saved = await pinion.settings.setAfk(optimistic);
    const sanitized = sanitizeAskUserAfkSettings(saved, optimistic);
    hydrated = true;
    notifySubscribers(sanitized);
    return sanitized;
  } catch {
    return optimistic;
  }
}

/**
 * Live AFK auto-decision preferences synced with the Pinion server DB.
 * Starts cleanly with defaults (`{ enabled: false, timeoutSec: 60 }`) for SSR.
 */
export function useAskUserAfkSettings(): AskUserAfkSettings {
  const settings = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    if (!hydrated) {
      void refreshAskUserAfkSettings();
    }
  }, []);

  return settings;
}
