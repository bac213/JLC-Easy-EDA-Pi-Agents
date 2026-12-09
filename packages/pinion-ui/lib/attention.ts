/**
 * ACK attention: when any session blocks on an unanswered extension dialog
 * (ask_user / select / confirm / input / editor) the user must notice it even
 * if they are looking at another session, another tab, or another window.
 *
 * This module is isomorphic: the pure helpers (alert derivation, diffing,
 * prefs parsing) are unit-tested; the browser helpers (chime, desktop
 * notification) feature-detect and no-op on the server.
 */

import type { RunningProcessInfo, SessionListItem } from "./control/types";

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

export interface AttentionPrefs {
  /** Play a chime for every new ACK request. */
  sound: boolean;
  /** 0..1 */
  volume: number;
  /** Re-chime every REPEAT_MS while something is still unanswered. */
  repeat: boolean;
  /** System notification while the tab is hidden (needs permission). */
  desktop: boolean;
  /** "(2) awaiting · Pinion" in the tab title. */
  titleBadge: boolean;
}

export const ATTENTION_STORAGE_KEY = "pinion.attention";
export const ATTENTION_PREFS_EVENT = "pinion:attention-prefs";
export const REPEAT_MS = 120_000;

export const DEFAULT_ATTENTION_PREFS: AttentionPrefs = {
  sound: true,
  volume: 0.6,
  repeat: false,
  desktop: false,
  titleBadge: true,
};

export function parseAttentionPrefs(raw: string | null | undefined): AttentionPrefs {
  if (!raw) return { ...DEFAULT_ATTENTION_PREFS };
  try {
    const p = JSON.parse(raw) as Partial<Record<keyof AttentionPrefs, unknown>>;
    const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
    const vol =
      typeof p.volume === "number" && Number.isFinite(p.volume)
        ? Math.min(1, Math.max(0, p.volume))
        : DEFAULT_ATTENTION_PREFS.volume;
    return {
      sound: bool(p.sound, DEFAULT_ATTENTION_PREFS.sound),
      volume: vol,
      repeat: bool(p.repeat, DEFAULT_ATTENTION_PREFS.repeat),
      desktop: bool(p.desktop, DEFAULT_ATTENTION_PREFS.desktop),
      titleBadge: bool(p.titleBadge, DEFAULT_ATTENTION_PREFS.titleBadge),
    };
  } catch {
    return { ...DEFAULT_ATTENTION_PREFS };
  }
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readAttentionPrefs(): AttentionPrefs {
  try {
    return parseAttentionPrefs(storage()?.getItem(ATTENTION_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_ATTENTION_PREFS };
  }
}

/** Persist and broadcast so every mounted consumer picks the change up live. */
export function writeAttentionPrefs(prefs: AttentionPrefs): void {
  try {
    storage()?.setItem(ATTENTION_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* storage blocked — in-memory broadcast still works */
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ATTENTION_PREFS_EVENT, { detail: prefs }));
  }
}

// ---------------------------------------------------------------------------
// Alert derivation (pure)
// ---------------------------------------------------------------------------

export interface AttentionAlert {
  /** `${sessionId}:${dialogId}` of the oldest pending dialog. */
  key: string;
  sessionId: string;
  dialogId: string;
  sessionName: string;
  role: string | null;
  parentName: string | null;
  title: string;
  method: string;
  /** Number of dialogs queued on this session. */
  count: number;
  since: number;
}

/**
 * One alert per blocked session (its oldest dialog), oldest first. Session
 * metadata comes from the sidebar list when available so names match the tree.
 */
export function deriveAlerts(
  processes: RunningProcessInfo[],
  sessions: SessionListItem[],
): AttentionAlert[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const out: AttentionAlert[] = [];
  for (const p of processes) {
    if (!p.sessionId || !p.pendingDialogs || p.pendingDialogs.length === 0) continue;
    const dialogs = [...p.pendingDialogs].sort((a, b) => a.since - b.since);
    const first = dialogs[0]!;
    const row = byId.get(p.sessionId);
    const parent = row?.parentSessionId ? byId.get(row.parentSessionId) : undefined;
    out.push({
      key: `${p.sessionId}:${first.id}`,
      sessionId: p.sessionId,
      dialogId: first.id,
      sessionName: row?.name || p.name || p.sessionId,
      role: row?.agentRole ?? null,
      parentName: parent?.name ?? null,
      title: first.title,
      method: first.method,
      count: dialogs.length,
      since: first.since,
    });
  }
  return out.sort((a, b) => a.since - b.since);
}

/** Every pending dialog key across processes (used to detect *new* requests). */
export function pendingDialogKeys(processes: RunningProcessInfo[]): Set<string> {
  const keys = new Set<string>();
  for (const p of processes) {
    if (!p.sessionId) continue;
    for (const d of p.pendingDialogs ?? []) keys.add(`${p.sessionId}:${d.id}`);
  }
  return keys;
}

/** Keys present in `next` but not in `prev`. */
export function newKeys(prev: ReadonlySet<string>, next: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const k of next) if (!prev.has(k)) out.push(k);
  return out;
}

/** "8s", "3m", "1h 05m". */
export function formatWait(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, "0")}m`;
}

// ---------------------------------------------------------------------------
// Browser effects
// ---------------------------------------------------------------------------

type AudioCtor = typeof AudioContext;

let audioCtx: AudioContext | null = null;

function getAudio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (audioCtx) return audioCtx;
  const Ctor =
    (window as unknown as { AudioContext?: AudioCtor }).AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    audioCtx = new Ctor();
  } catch {
    audioCtx = null;
  }
  return audioCtx;
}

/**
 * Browsers start AudioContext suspended until a user gesture. Call once on
 * mount: the first pointer/key press anywhere resumes the context so later
 * background chimes are allowed.
 */
export function installAudioUnlock(): () => void {
  if (typeof window === "undefined") return () => {};
  const unlock = () => {
    const ctx = getAudio();
    if (ctx && ctx.state === "suspended") void ctx.resume().catch(() => {});
  };
  const opts = { capture: true, passive: true } as const;
  window.addEventListener("pointerdown", unlock, opts);
  window.addEventListener("keydown", unlock, opts);
  return () => {
    window.removeEventListener("pointerdown", unlock, opts);
    window.removeEventListener("keydown", unlock, opts);
  };
}

/**
 * Two-note glass chime (G5 → C6) synthesised with WebAudio — no asset to ship,
 * soft attack, bell-like partials, ~1s tail.
 */
export function playAckChime(volume = DEFAULT_ATTENTION_PREFS.volume): void {
  const ctx = getAudio();
  if (!ctx || volume <= 0) return;

  const schedule = () => {
    const now = ctx.currentTime + 0.02;
    const master = ctx.createGain();
    master.gain.value = Math.min(1, volume) * 0.34;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 5400;
    master.connect(lp).connect(ctx.destination);

    const note = (freq: number, at: number, len: number) => {
      // [ratio, relative gain, decay factor] — slight inharmonic upper partial = warm glass bell
      const partials: Array<[number, number, number]> = [
        [1, 1, 1],
        [2, 0.28, 0.55],
        [2.76, 0.12, 0.35],
      ];
      for (const [ratio, g, decay] of partials) {
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq * ratio;
        env.gain.setValueAtTime(0.0001, at);
        env.gain.exponentialRampToValueAtTime(g, at + 0.012);
        env.gain.exponentialRampToValueAtTime(0.0001, at + len * decay);
        osc.connect(env).connect(master);
        osc.start(at);
        osc.stop(at + len + 0.05);
      }
    };
    note(783.99, now, 0.9);
    note(1046.5, now + 0.14, 1.15);
  };

  if (ctx.state === "suspended") {
    void ctx.resume().then(schedule).catch(() => {});
  } else {
    schedule();
  }
}

export type DesktopPermission = "granted" | "denied" | "default" | "unsupported";

export function desktopPermission(): DesktopPermission {
  if (typeof window === "undefined" || !("Notification" in window)) return "unsupported";
  return Notification.permission as DesktopPermission;
}

export async function requestDesktopPermission(): Promise<DesktopPermission> {
  if (desktopPermission() === "unsupported") return "unsupported";
  try {
    return (await Notification.requestPermission()) as DesktopPermission;
  } catch {
    return desktopPermission();
  }
}

export function showDesktopNotification(
  title: string,
  body: string,
  tag: string,
  onClick?: () => void,
): void {
  if (desktopPermission() !== "granted") return;
  try {
    const n = new Notification(title, { body, tag, silent: true });
    n.onclick = () => {
      window.focus();
      onClick?.();
      n.close();
    };
  } catch {
    /* some embeds (iframes, webviews) refuse construction */
  }
}
