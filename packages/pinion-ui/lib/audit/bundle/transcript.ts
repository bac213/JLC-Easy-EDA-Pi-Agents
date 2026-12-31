import { stripAdvisorReviewTags } from "@/lib/advisorCard";
import { sanitizeAuditValue, sha256Hex } from "./crypto";
import { mapPiToolToReplayRoute } from "./toolRoutes";
import type {
  AuditBundleManifest,
  AuditReplayStep,
  AuditTimelineEvent,
  ExtractedMediaItem,
  ResolvedSessionSource,
} from "./types";

// ============================================================================
// 5. Transcript Processor (Sanitize + Extract Media + Unified Timeline + Verdicts)
// ============================================================================

function extFromMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("svg")) return "svg";
  return "png";
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") {
      const t = (b as { text?: unknown }).text;
      if (typeof t === "string" && t) parts.push(t);
    }
  }
  return parts.join("\n");
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || trimmed.length > 262_144) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function buildAdvisorReviewTimelineEvent(opts: {
  tsIso: string;
  tsMs: number;
  session: ResolvedSessionSource;
  content: unknown;
  details: unknown;
}): AuditTimelineEvent {
  const d =
    opts.details && typeof opts.details === "object" && !Array.isArray(opts.details)
      ? (opts.details as Record<string, unknown>)
      : {};
  const outcome = typeof d.outcome === "string" && d.outcome.trim() ? d.outcome.trim() : "advice";
  const triggerReason =
    typeof d.triggerReason === "string" && d.triggerReason.trim() ? d.triggerReason.trim() : "steps";
  const providerId = typeof d.providerId === "string" ? d.providerId.trim() : "";
  const modelId = typeof d.modelId === "string" ? d.modelId.trim() : "";
  const advisorModel =
    providerId && modelId ? `${providerId}/${modelId}` : modelId || providerId || undefined;
  const durationMs =
    typeof d.durationMs === "number" && Number.isFinite(d.durationMs) && d.durationMs > 0
      ? d.durationMs
      : undefined;
  const rawInput =
    typeof d.inputTokens === "number" && Number.isFinite(d.inputTokens) && d.inputTokens > 0
      ? d.inputTokens
      : 0;
  const cacheRead =
    typeof d.cacheReadTokens === "number" &&
    Number.isFinite(d.cacheReadTokens) &&
    d.cacheReadTokens > 0
      ? d.cacheReadTokens
      : 0;
  // `details.inputTokens` from advisor/engine.ts is total input (already including cacheReadTokens).
  const input = Math.max(rawInput, cacheRead);
  const output =
    typeof d.outputTokens === "number" && Number.isFinite(d.outputTokens) && d.outputTokens > 0
      ? d.outputTokens
      : 0;
  const total = input + output;

  const rawText = stripAdvisorReviewTags(extractTextFromContent(opts.content));
  const rawSummary = typeof d.summaryText === "string" ? d.summaryText.trim() : "";
  const summaryText =
    typeof sanitizeAuditValue(rawSummary) === "string"
      ? String(sanitizeAuditValue(rawSummary))
      : rawSummary;
  const text = (
    outcome === "no_concerns" ? summaryText || "NO_CONCERNS" : rawText || summaryText || outcome
  ).slice(0, 2000);
  const isError =
    outcome === "provider_error" ||
    outcome === "timed_out" ||
    outcome === "context_overflow" ||
    outcome === "model_unavailable";

  return {
    seq: 0,
    ts: opts.tsIso,
    tsMs: opts.tsMs,
    sessionId: opts.session.sessionId,
    sessionName: opts.session.name,
    role: opts.session.agentRole,
    kind: "advisor_review",
    isError,
    ...(durationMs !== undefined ? { durationMs } : {}),
    text,
    advisorOutcome: outcome,
    advisorTrigger: triggerReason,
    ...(advisorModel ? { advisorModel } : {}),
    advisorTokens: { input, cacheRead, output, total },
  };
}

export function extractVerdictFromToolOrLedger(
  keyName: string,
  obj: Record<string, unknown> | null,
  verdicts: AuditBundleManifest["verdicts"],
): string | null {
  if (!obj) return null;
  const rawVerdict =
    typeof obj.verdict === "string" && obj.verdict.trim()
      ? obj.verdict.trim()
      : typeof obj.ok === "boolean"
        ? obj.ok
          ? "pass"
          : "fail"
        : null;
  const k = keyName.toLowerCase();
  if (k.includes("pcb/dfm") || k === "eda_pcb_dfm_check") {
    if (rawVerdict) verdicts.pcb_dfm = rawVerdict;
  } else if (k.includes("pcb/simulate") || k === "eda_pcb_simulate") {
    if (rawVerdict) verdicts.pcb_sim = rawVerdict;
  } else if (k.includes("pcb/audit") || k === "eda_pcb_full_audit" || k.includes("pcb/drc")) {
    if (rawVerdict) verdicts.pcb_drc = rawVerdict;
  } else if (k.includes("sch/audit") || k === "eda_sch_audit") {
    if (rawVerdict) verdicts.sch_audit = rawVerdict;
  } else if (k.includes("eda/drc") || k === "eda_drc_check") {
    const errs =
      typeof obj.error_count === "number"
        ? obj.error_count
        : typeof obj.errors === "number"
          ? obj.errors
          : Array.isArray(obj.errors)
            ? obj.errors.length
            : null;
    if (errs !== null) verdicts.sch_drc = errs === 0 ? "pass" : `fail (${errs} errors)`;
    else if (rawVerdict) verdicts.sch_drc = rawVerdict;
  }
  return rawVerdict;
}

export function processPiJsonlForBundle(opts: {
  rawText: string;
  session: ResolvedSessionSource;
  includeMedia: boolean;
  mediaMap: Map<string, ExtractedMediaItem>;
  verdicts: AuditBundleManifest["verdicts"];
}): {
  sanitizedJsonl: string;
  events: AuditTimelineEvent[];
  fallbackReplaySteps: AuditReplayStep[];
  initialPrompt: { session_id: string; role: string; ts: string; text: string } | null;
} {
  const lines = opts.rawText.split(/\r?\n/);
  const outLines: string[] = [];
  const events: AuditTimelineEvent[] = [];
  const fallbackReplaySteps: AuditReplayStep[] = [];
  let initialPrompt: { session_id: string; role: string; ts: string; text: string } | null = null;

  const pendingToolCalls = new Map<
    string,
    { toolName: string; args: Record<string, unknown>; ts: string }
  >();

  const extractContentImages = (content: unknown, labelPrefix: string): { cleaned: unknown; mediaRefs: string[] } => {
    const mediaRefs: string[] = [];
    if (!Array.isArray(content)) return { cleaned: sanitizeAuditValue(content), mediaRefs };
    const cleaned = content.map((block, idx) => {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "image" &&
        typeof (block as { data?: unknown }).data === "string" &&
        ((block as { data: string }).data.length > 256)
      ) {
        const b = block as { data: string; mimeType?: string };
        const mimeType = b.mimeType || "image/png";
        const buf = Buffer.from(b.data, "base64");
        const hash = sha256Hex(buf);
        const relPath = `media/${hash.slice(0, 16)}.${extFromMime(mimeType)}`;
        if (opts.includeMedia && !opts.mediaMap.has(relPath) && opts.mediaMap.size < 120) {
          opts.mediaMap.set(relPath, {
            path: relPath,
            label: `${labelPrefix} #${idx + 1}`,
            mimeType,
            bytes: buf.length,
            sha256: hash,
            data: buf,
          });
        }
        mediaRefs.push(relPath);
        return {
          type: "image_ref",
          path: relPath,
          mimeType,
          bytes: buf.length,
          sha256: hash,
        };
      }
      return sanitizeAuditValue(block);
    });
    return { cleaned, mediaRefs };
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryType = typeof obj.type === "string" ? obj.type : "";
    const rawTs = obj.timestamp;
    const tsMs =
      typeof rawTs === "number"
        ? rawTs
        : typeof rawTs === "string"
          ? Date.parse(rawTs) || opts.session.createdAt
          : opts.session.createdAt;
    const tsIso = new Date(tsMs).toISOString();

    if (entryType === "compaction") {
      outLines.push(JSON.stringify(sanitizeAuditValue(obj)));
      events.push({
        seq: 0,
        ts: tsIso,
        tsMs,
        sessionId: opts.session.sessionId,
        sessionName: opts.session.name,
        role: opts.session.agentRole,
        kind: "compaction",
        text: "上下文压缩（Compaction）",
      });
      continue;
    }

    if (entryType === "custom" || entryType === "custom_message") {
      outLines.push(JSON.stringify(sanitizeAuditValue(obj)));
      if (obj.customType === "eda.cot.circuit_breaker") {
        events.push({
          seq: 0,
          ts: tsIso,
          tsMs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "cot_circuit_breaker",
          isError: true,
          text:
            typeof obj.content === "string"
              ? obj.content.slice(0, 600)
              : "触发 32k CoT 思考熔断",
        });
      } else if (obj.customType === "eda.advisor.review") {
        events.push(
          buildAdvisorReviewTimelineEvent({
            tsIso,
            tsMs,
            session: opts.session,
            content: obj.content,
            details: obj.details,
          }),
        );
      }
      continue;
    }

    if (entryType !== "message" || !obj.message || typeof obj.message !== "object") {
      outLines.push(JSON.stringify(sanitizeAuditValue(obj)));
      continue;
    }

    const msg = obj.message as Record<string, unknown>;
    const msgRole = typeof msg.role === "string" ? msg.role : "";
    const msgTs =
      typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : tsMs;
    const msgIso = new Date(msgTs).toISOString();

    const { cleaned: cleanedContent, mediaRefs } = extractContentImages(
      msg.content,
      `${opts.session.agentRole} · ${typeof msg.toolName === "string" ? msg.toolName : msgRole}`,
    );

    const sanitizedMsg: Record<string, unknown> = {
      ...(sanitizeAuditValue({ ...msg, content: undefined }) as Record<string, unknown>),
      content: cleanedContent,
    };
    outLines.push(JSON.stringify({ ...sanitizeAuditValue({ ...obj, message: undefined }) as Record<string, unknown>, message: sanitizedMsg }));

    if (msgRole === "custom" && msg.customType === "eda.cot.circuit_breaker") {
      events.push({
        seq: 0,
        ts: msgIso,
        tsMs: msgTs,
        sessionId: opts.session.sessionId,
        sessionName: opts.session.name,
        role: opts.session.agentRole,
        kind: "cot_circuit_breaker",
        isError: true,
        text: extractTextFromContent(cleanedContent).slice(0, 600) || "触发 32k CoT 思考熔断",
      });
      continue;
    }

    if (msgRole === "custom" && msg.customType === "eda.advisor.review") {
      events.push(
        buildAdvisorReviewTimelineEvent({
          tsIso: msgIso,
          tsMs: msgTs,
          session: opts.session,
          content: cleanedContent,
          details: msg.details,
        }),
      );
      continue;
    }

    if (msgRole === "user") {
      const txt = extractTextFromContent(cleanedContent).trim();
      if (!initialPrompt && txt) {
        initialPrompt = {
          session_id: opts.session.sessionId,
          role: opts.session.agentRole,
          ts: msgIso,
          text: txt.slice(0, 4000),
        };
      }
      if (txt || mediaRefs.length > 0) {
        events.push({
          seq: 0,
          ts: msgIso,
          tsMs: msgTs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "user",
          text: txt,
          ...(mediaRefs.length ? { mediaRefs } : {}),
        });
      }
      continue;
    }

    if (msgRole === "assistant") {
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
      const durationMs =
        typeof msg.durationMs === "number" && msg.durationMs > 0 ? msg.durationMs : undefined;
      const blocks = Array.isArray(cleanedContent) ? cleanedContent : [];
      const textParts: string[] = [];
      const thinkingParts: string[] = [];

      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        const blk = b as Record<string, unknown>;
        if (blk.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
          textParts.push(blk.text);
        } else if (blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking.trim()) {
          thinkingParts.push(blk.thinking);
        } else if (blk.type === "toolCall" && typeof blk.name === "string") {
          const callId = typeof blk.id === "string" ? blk.id : `${msgTs}_${blk.name}`;
          const argsObj =
            blk.arguments && typeof blk.arguments === "object" && !Array.isArray(blk.arguments)
              ? (blk.arguments as Record<string, unknown>)
              : {};
          pendingToolCalls.set(callId, {
            toolName: blk.name,
            args: argsObj,
            ts: msgIso,
          });
          events.push({
            seq: 0,
            ts: msgIso,
            tsMs: msgTs,
            sessionId: opts.session.sessionId,
            sessionName: opts.session.name,
            role: opts.session.agentRole,
            kind: "tool_call",
            toolName: blk.name,
            toolCallId: callId,
            argsPreview: JSON.stringify(argsObj, null, 2),
          });
        }
      }

      if (thinkingParts.length > 0) {
        events.push({
          seq: 0,
          ts: msgIso,
          tsMs: msgTs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "thinking",
          text: thinkingParts.join("\n"),
        });
      }
      if (textParts.length > 0 || stopReason === "error" || stopReason === "aborted") {
        events.push({
          seq: 0,
          ts: msgIso,
          tsMs: msgTs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "assistant_text",
          isError: stopReason === "error" || stopReason === "aborted",
          durationMs,
          text:
            textParts.join("\n") ||
            (typeof msg.errorMessage === "string" ? msg.errorMessage : `stopReason: ${stopReason}`),
        });
      }
      continue;
    }

    if (msgRole === "toolResult") {
      const toolName =
        typeof msg.toolName === "string" && msg.toolName.trim() ? msg.toolName.trim() : "unknown";
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const txt = extractTextFromContent(cleanedContent);
      const parsedObj = parseJsonSafe(txt);
      const hardErr = msg.isError === true;
      const softErr = !hardErr && parsedObj?.ok === false;
      const verdict = extractVerdictFromToolOrLedger(toolName, parsedObj, opts.verdicts);

      events.push({
        seq: 0,
        ts: msgIso,
        tsMs: msgTs,
        sessionId: opts.session.sessionId,
        sessionName: opts.session.name,
        role: opts.session.agentRole,
        kind: "tool_result",
        toolName,
        toolCallId: callId,
        isError: hardErr || softErr,
        softError: softErr,
        resultPreview: txt,
        ...(mediaRefs.length ? { mediaRefs } : {}),
      });

      const paired = callId ? pendingToolCalls.get(callId) : undefined;
      if (paired) {
        pendingToolCalls.delete(callId!);
        const route = mapPiToolToReplayRoute(toolName, paired.args);
        if (route) {
          fallbackReplaySteps.push({
            step: 0,
            source: "pi_tool_call",
            ts: paired.ts,
            session_id: opts.session.sessionId,
            role: opts.session.agentRole,
            kind: route.kind,
            category: route.category,
            method: route.method,
            endpoint: route.endpoint,
            tool_name: toolName,
            body: paired.args,
            expected_ok: !(hardErr || softErr),
            expected_verdict: verdict,
            replayable: route.replayable,
            ...(route.skipReason ? { skip_reason: route.skipReason } : {}),
          });
        }
      }
    }
  }

  return {
    sanitizedJsonl: outLines.join("\n") + (outLines.length ? "\n" : ""),
    events,
    fallbackReplaySteps,
    initialPrompt,
  };
}
