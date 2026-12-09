"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { RunningProcessInfo, SessionListItem } from "@/lib/control/types";
import {
  ATTENTION_PREFS_EVENT,
  ATTENTION_STORAGE_KEY,
  DEFAULT_ATTENTION_PREFS,
  REPEAT_MS,
  deriveAlerts,
  installAudioUnlock,
  newKeys,
  pendingDialogKeys,
  playAckChime,
  readAttentionPrefs,
  showDesktopNotification,
  type AttentionAlert,
  type AttentionPrefs,
} from "@/lib/attention";
import { useI18n } from "@/components/I18nProvider";

let cachedRaw: string | null | undefined;
let cachedPrefs: AttentionPrefs = DEFAULT_ATTENTION_PREFS;

function readPrefsSnapshot(): AttentionPrefs {
  let raw: string | null = null;
  try {
    raw = typeof window === "undefined" ? null : window.localStorage.getItem(ATTENTION_STORAGE_KEY);
  } catch {
    raw = null;
  }
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedPrefs = readAttentionPrefs();
  }
  return cachedPrefs;
}

function subscribePrefs(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onPrefs = (e: Event) => {
    const detail = (e as CustomEvent<AttentionPrefs>).detail;
    if (detail) {
      cachedRaw = JSON.stringify(detail);
      cachedPrefs = detail;
    } else {
      cachedRaw = undefined;
    }
    onChange();
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key === ATTENTION_STORAGE_KEY) {
      cachedRaw = undefined;
      onChange();
    }
  };
  window.addEventListener(ATTENTION_PREFS_EVENT, onPrefs);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(ATTENTION_PREFS_EVENT, onPrefs);
    window.removeEventListener("storage", onStorage);
  };
}

/** Live ACK preferences (shared across components via a window event). */
export function useAttentionPrefs(): AttentionPrefs {
  return useSyncExternalStore(
    subscribePrefs,
    readPrefsSnapshot,
    () => DEFAULT_ATTENTION_PREFS,
  );
}

export interface AttentionState {
  /** Every blocked session, oldest first. */
  alerts: AttentionAlert[];
  /** Alerts to surface as sidebar cards (snoozed + the open session removed). */
  visibleAlerts: AttentionAlert[];
  dismiss: (key: string) => void;
}

/**
 * Turns the process poll into user-facing ACK alerts: a chime and an optional
 * desktop notification for every *new* request, a tab-title badge while any
 * are open, and the list the sidebar strip renders.
 */
export function useAttention({
  processes,
  sessions,
  activeId,
  ready,
  onOpen,
}: {
  processes: RunningProcessInfo[];
  sessions: SessionListItem[];
  activeId: string | null;
  /** False until the first process poll lands (no chime for pre-existing state). */
  ready: boolean;
  onOpen: (sessionId: string) => void;
}): AttentionState {
  const { t } = useI18n();
  const prefs = useAttentionPrefs();
  const alerts = useMemo(() => deriveAlerts(processes, sessions), [processes, sessions]);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());

  const seen = useRef<Set<string> | null>(null);
  const prefsRef = useRef(prefs);
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    prefsRef.current = prefs;
    onOpenRef.current = onOpen;
  });

  useEffect(() => installAudioUnlock(), []);

  // New requests → chime + desktop notification.
  useEffect(() => {
    if (!ready) return;
    const keys = pendingDialogKeys(processes);
    const prev = seen.current;
    seen.current = keys;
    if (prev === null) return; // first snapshot after load: just remember it
    const fresh = newKeys(prev, keys);
    if (fresh.length === 0) return;
    const p = prefsRef.current;
    if (p.sound) playAckChime(p.volume);
    if (p.desktop && typeof document !== "undefined" && document.hidden) {
      const freshSessions = new Set(fresh.map((k) => k.slice(0, k.indexOf(":"))));
      for (const a of alerts) {
        if (!freshSessions.has(a.sessionId)) continue;
        showDesktopNotification(
          t("ack.notifyTitle", { name: a.sessionName }),
          a.title || t("ack.fallbackTitle"),
          `pinion-ack-${a.sessionId}`,
          () => onOpenRef.current(a.sessionId),
        );
      }
    }
  }, [processes, alerts, ready, t]);

  const liveKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    liveKeysRef.current = new Set(alerts.map((a) => a.key));
  }, [alerts]);

  // Optional reminder chime while anything stays unanswered.
  const openCount = alerts.length;
  useEffect(() => {
    if (!prefs.repeat || !prefs.sound || openCount === 0) return;
    const id = setInterval(() => playAckChime(prefsRef.current.volume), REPEAT_MS);
    return () => clearInterval(id);
  }, [prefs.repeat, prefs.sound, openCount]);

  // Tab title badge.
  const baseTitle = useRef<string | null>(null);
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (prefs.titleBadge && openCount > 0) {
      if (baseTitle.current === null) baseTitle.current = document.title;
      document.title = t("ack.docTitle", { count: openCount });
    } else if (baseTitle.current !== null) {
      document.title = baseTitle.current;
      baseTitle.current = null;
    }
  }, [openCount, prefs.titleBadge, t]);
  useEffect(
    () => () => {
      if (baseTitle.current !== null) document.title = baseTitle.current;
    },
    [],
  );

  const dismiss = useCallback((key: string) => {
    setDismissed((prev) => {
      const next = new Set<string>();
      for (const k of prev) if (liveKeysRef.current.has(k)) next.add(k);
      next.add(key);
      return next;
    });
  }, []);

  const visibleAlerts = useMemo(
    () => alerts.filter((a) => a.sessionId !== activeId && !dismissed.has(a.key)),
    [alerts, activeId, dismissed],
  );

  return { alerts, visibleAlerts, dismiss };
}
