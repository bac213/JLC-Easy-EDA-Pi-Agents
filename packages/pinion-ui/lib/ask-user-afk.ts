/**
 * Isomorphic AFK (unattended / auto-decision) configuration & recommended-option
 * resolution for `ask_user` and `extension_ui_request` prompts.
 *
 * Shared safely between the server runtime (`lib/pi/manager.ts`, `lib/control`)
 * and React client components/hooks — must stay free of Node/Bun/DOM/React imports.
 */

import type { ExtensionUiRequest } from "./control/types";

export interface AskUserAfkSettings {
  /** Whether unanswered decision prompts auto-submit after `timeoutSec`. */
  enabled: boolean;
  /** Seconds to wait before auto-selecting the recommended option. */
  timeoutSec: number;
}

export const MIN_AFK_TIMEOUT_SEC = 5;
export const MAX_AFK_TIMEOUT_SEC = 3600;
export const AFK_PRESET_SECONDS = [15, 30, 60, 120, 300] as const;

export const DEFAULT_ASK_USER_AFK_SETTINGS: AskUserAfkSettings = {
  enabled: false,
  timeoutSec: 60,
};

export interface AskUserBatchQuestion {
  id: string;
  question: string;
  options: string[];
  recommended?: string | string[];
  multi_select?: boolean;
  allow_custom?: boolean;
}

export interface AskUserBatchPayload {
  __eda_ask_user_v1: true;
  title: string;
  questions: AskUserBatchQuestion[];
}

export interface AutoAnswerPayload {
  value?: string;
  confirmed?: boolean;
  /** Concise human-readable description of what was automatically chosen. */
  summary: string;
}

const NO_ANSWER_TEXT = "用户没有对这个问题做回答。";

/** Matches explicit recommendation markers inside option strings. */
const RECOMMENDED_MARKER_RX =
  /(?:[\(（\[【]\s*(?:推荐|首选|建议|默认推荐|recommended|default)\s*[\)）\]】]|^(?:推荐|首选|recommended)\s*[:：])/i;

/** Strip common recommendation markers for forgiving fuzzy comparisons. */
function normalizeOptionForMatch(raw: string): string {
  return raw
    .replace(/[\(（\[【]\s*(?:推荐|首选|建议|默认推荐|recommended|default)\s*[\)）\]】]/gi, "")
    .replace(/^(?:推荐|首选|recommended)\s*[:：]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function clampAfkTimeoutSec(raw: unknown, fallback = DEFAULT_ASK_USER_AFK_SETTINGS.timeoutSec): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_AFK_TIMEOUT_SEC, Math.max(MIN_AFK_TIMEOUT_SEC, Math.round(n)));
}

export function sanitizeAskUserAfkSettings(
  raw: unknown,
  fallback: AskUserAfkSettings = DEFAULT_ASK_USER_AFK_SETTINGS,
): AskUserAfkSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...fallback };
  }
  const rec = raw as Record<string, unknown>;
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : fallback.enabled;
  const timeoutSec =
    rec.timeoutSec !== undefined
      ? clampAfkTimeoutSec(rec.timeoutSec, fallback.timeoutSec)
      : fallback.timeoutSec;
  return { enabled, timeoutSec };
}

export function parseAskUserBatch(
  dialog: Pick<ExtensionUiRequest, "method" | "prefill" | "title">,
): AskUserBatchPayload | null {
  if (dialog.method !== "editor" || typeof dialog.prefill !== "string") return null;
  if (!dialog.prefill.trimStart().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(dialog.prefill) as Partial<AskUserBatchPayload>;
    if (
      parsed &&
      parsed.__eda_ask_user_v1 === true &&
      Array.isArray(parsed.questions) &&
      parsed.questions.length > 0
    ) {
      return {
        __eda_ask_user_v1: true,
        title:
          typeof parsed.title === "string" && parsed.title ? parsed.title : (dialog.title ?? ""),
        questions: parsed.questions.filter(
          (q): q is AskUserBatchQuestion =>
            Boolean(
              q &&
                typeof q.id === "string" &&
                typeof q.question === "string" &&
                Array.isArray(q.options),
            ),
        ),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function matchOptionByRecommendationText(options: string[], recText: string): string | null {
  const trimmed = recText.trim();
  if (!trimmed) return null;

  const exact = options.find((o) => o === recText || o.trim() === trimmed);
  if (exact) return exact;

  const lower = trimmed.toLowerCase();
  const ci = options.find((o) => o.trim().toLowerCase() === lower);
  if (ci) return ci;

  const normRec = normalizeOptionForMatch(trimmed);
  if (normRec) {
    const stripped = options.find((o) => normalizeOptionForMatch(o) === normRec);
    if (stripped) return stripped;
  }

  return null;
}

/**
 * Resolve which option(s) count as recommended for a single `ask_user` question:
 * 1. Explicit `question.recommended` field (matched against `options`).
 * 2. Option(s) explicitly tagged `(推荐)` / `[推荐]` / `(Recommended)`.
 * 3. Fallback to the first option (`options[0]`), which prompts recommend listing first.
 */
export function resolveRecommendedSelection(
  question: Pick<AskUserBatchQuestion, "options" | "multi_select" | "recommended">,
): string[] {
  const options = Array.isArray(question.options)
    ? question.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
    : [];
  if (options.length === 0) return [];

  const recList =
    typeof question.recommended === "string"
      ? [question.recommended]
      : Array.isArray(question.recommended)
        ? question.recommended.filter((x): x is string => typeof x === "string")
        : [];

  if (recList.length > 0) {
    const matched: string[] = [];
    for (const r of recList) {
      const hit = matchOptionByRecommendationText(options, r);
      if (hit && !matched.includes(hit)) matched.push(hit);
    }
    if (matched.length > 0) {
      return question.multi_select ? matched : [matched[0]!];
    }
  }

  const marked = options.filter((opt) => RECOMMENDED_MARKER_RX.test(opt));
  if (marked.length > 0) {
    return question.multi_select ? marked : [marked[0]!];
  }

  return [options[0]!];
}

/**
 * Check whether an option belongs to the resolved recommended set for UI badges.
 */
export function isRecommendedOption(
  question: Pick<AskUserBatchQuestion, "options" | "multi_select" | "recommended">,
  option: string,
): boolean {
  return resolveRecommendedSelection(question).includes(option);
}

/**
 * Build the `extension_ui_response` payload for a pending dialog when AFK mode
 * expires, or `null` if the prompt type requires manual free-text input.
 */
export function buildAutoAnswerPayloadForDialog(
  dialog: Pick<ExtensionUiRequest, "method" | "prefill" | "title" | "options">,
): AutoAnswerPayload | null {
  const batch = parseAskUserBatch(dialog);
  if (batch) {
    const answers = batch.questions.map((q) => {
      const selected = resolveRecommendedSelection(q);
      return {
        id: q.id,
        question: q.question,
        selected,
        ...(selected.length === 0 ? { answer: NO_ANSWER_TEXT } : {}),
      };
    });
    const summaryParts = answers
      .map((a) => a.selected.join("、"))
      .filter((s) => s.length > 0);
    return {
      value: JSON.stringify({
        answers,
        note: "[挂机模式自动确认] 超过设定时长未操作，已自动采纳推荐选项。",
      }),
      summary: summaryParts.join(" | ") || batch.title || "推荐方案",
    };
  }

  if (dialog.method === "select") {
    const options = Array.isArray(dialog.options)
      ? dialog.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
      : [];
    if (options.length === 0) return null;
    const picked = resolveRecommendedSelection({ options, multi_select: false })[0];
    if (!picked) return null;
    return {
      value: picked,
      summary: picked,
    };
  }

  if (dialog.method === "confirm") {
    return {
      confirmed: true,
      summary: dialog.title?.trim() ? `${dialog.title.trim()}（确认）` : "确认",
    };
  }

  return null;
}

export function isDialogAutoAnswerable(
  dialog: Pick<ExtensionUiRequest, "method" | "prefill" | "title" | "options">,
): boolean {
  return buildAutoAnswerPayloadForDialog(dialog) !== null;
}
