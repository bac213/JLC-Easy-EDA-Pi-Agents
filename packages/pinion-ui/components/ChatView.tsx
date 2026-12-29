"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type WheelEvent } from "react";
import {
  Archive,
  ArrowDown,
  ChevronDown,
  CircuitBoard,
  Copy,
  Download,
  Eraser,
  FileCode2,
  FileJson,
  FileText,
  GitFork,
  Layers,
  Loader2,
  MoreHorizontal,
  Pencil,
  ShieldCheck,
  Shrink,
  Sparkles,
} from "lucide-react";
import { pinion, ClientError } from "@/lib/client";
import { exportDownloadUrl, exportFileName } from "@/lib/export-html";
import { sessionAuditExportUrl, type AuditExportFormat } from "@/lib/audit/export-urls";
import { useAppearancePrefs } from "@/hooks/useAppearance";
import { usePiSession } from "@/hooks/usePiSession";
import { cn, formatDuration, truncate } from "@/lib/utils";
import { useI18n } from "./I18nProvider";
import { Composer, type OutgoingImage } from "./Composer";
import { ModelPicker } from "./ModelPicker";
import {
  EMPTY_TOOL_LIVE,
  MessageList,
  StreamingDraftMessage,
  messageHasActiveTool,
} from "./MessageList";
import { MobileActionsMenu, type MobileAction } from "./MobileActionsMenu";
import { UsageStrip } from "./TokenStats";
import { DialogModal, Toasts } from "./Overlays";
import { inferSessionDomain, type AgentMessage, type DesignDomain, type PiModel, type Usage } from "@/lib/control/types";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** Initial settled transcript window for fast first-paint on large sessions. */
const INITIAL_VISIBLE_MESSAGES = 50;
/** Number of earlier settled messages prepended per "Load earlier" click. */
const LOAD_MORE_MESSAGES_STEP = 50;

function useAutoScroll({
  sessionId,
  messagesCount,
  loading,
  streaming,
  dialogsCount,
  smoothFollow,
  reducedMotion,
}: {
  sessionId: string;
  messagesCount: number;
  loading: boolean;
  streaming: boolean;
  dialogsCount: number;
  smoothFollow: boolean;
  reducedMotion: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const smoothRef = useRef(smoothFollow);
  const reducedRef = useRef(reducedMotion);
  const streamingRef = useRef(streaming);
  const glideRaf = useRef(0);
  const followRaf = useRef(0);
  const expandRaf = useRef(0);
  const isProgrammaticGlide = useRef(false);
  const glidingToBottom = useRef(false);
  const glideTargetTop = useRef<number | null>(null);
  const lastProgrammaticTop = useRef(0);
  const initialSnapPending = useRef(true);
  const initialSnapUntil = useRef(0);
  const [away, setAway] = useState(false);

  useEffect(() => {
    smoothRef.current = smoothFollow;
    reducedRef.current = reducedMotion;
    streamingRef.current = streaming;
  });

  const cancelFollow = useCallback(() => {
    if (followRaf.current && typeof window !== "undefined") {
      window.cancelAnimationFrame(followRaf.current);
      followRaf.current = 0;
    }
  }, []);

  const cancelGlide = useCallback(() => {
    cancelFollow();
    if (glideRaf.current && typeof window !== "undefined") {
      window.cancelAnimationFrame(glideRaf.current);
      glideRaf.current = 0;
    }
    isProgrammaticGlide.current = false;
    glidingToBottom.current = false;
    glideTargetTop.current = null;
  }, [cancelFollow]);

  const snapToBottom = useCallback(() => {
    cancelGlide();
    const el = ref.current;
    if (!el) return;
    stick.current = true;
    setAway(false);
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = target;
    lastProgrammaticTop.current = el.scrollTop;
  }, [cancelGlide]);

  /**
   * Single-rAF coalesced bottom snap used while pinned during active streaming
   * or live height growth. Avoids launching a 360ms exponential glide loop on
   * every ResizeObserver tick (which previously caused multi-rAF layout thrash).
   */
  const scheduleBottomSnap = useCallback(() => {
    if (!stick.current) return;
    if (isProgrammaticGlide.current) return;
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      const el = ref.current;
      if (!el) return;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = maxTop;
      lastProgrammaticTop.current = el.scrollTop;
      setAway((prev) => (prev ? false : prev));
      return;
    }
    if (followRaf.current) return;
    followRaf.current = window.requestAnimationFrame(() => {
      followRaf.current = 0;
      if (!stick.current) return;
      const el = ref.current;
      if (!el) return;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (Math.abs(maxTop - el.scrollTop) > 0.5) {
        lastProgrammaticTop.current = maxTop;
        el.scrollTop = maxTop;
      }
      setAway((prev) => (prev ? false : prev));
    });
  }, []);

  const startGlide = useCallback(
    (options?: { forceSmooth?: boolean; targetTop?: number | null }) => {
      cancelFollow();
      const el = ref.current;
      if (!el) return;
      const specificTarget = options?.targetTop ?? null;
      const allowSmooth = !reducedRef.current && (options?.forceSmooth || smoothRef.current);

      if (specificTarget === null) {
        if (!stick.current) return;
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        if (!allowSmooth || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
          el.scrollTop = maxTop;
          lastProgrammaticTop.current = el.scrollTop;
          setAway(false);
          return;
        }
        glidingToBottom.current = true;
        glideTargetTop.current = null;
      } else {
        const clamped = Math.max(0, Math.min(Math.max(0, el.scrollHeight - el.clientHeight), specificTarget));
        if (!allowSmooth || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
          el.scrollTop = clamped;
          lastProgrammaticTop.current = el.scrollTop;
          return;
        }
        glidingToBottom.current = false;
        glideTargetTop.current = clamped;
      }

      lastProgrammaticTop.current = el.scrollTop;
      isProgrammaticGlide.current = true;
      if (glideRaf.current) return;

      let prevTime = 0;
      const step = (now: number) => {
        glideRaf.current = 0;
        const scroller = ref.current;
        if (!scroller) {
          isProgrammaticGlide.current = false;
          glidingToBottom.current = false;
          glideTargetTop.current = null;
          return;
        }
        if (glideTargetTop.current === null && !stick.current) {
          isProgrammaticGlide.current = false;
          glidingToBottom.current = false;
          return;
        }

        const ts = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
        const dt = prevTime ? Math.min(48, Math.max(8, ts - prevTime)) : 16;
        prevTime = ts;
        // Frame-rate-independent exponential ease (~360ms to converge cleanly at any distance)
        const factor = 1 - Math.pow(0.001, dt / 360);

        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const target =
          glideTargetTop.current !== null ? Math.min(maxScroll, Math.max(0, glideTargetTop.current)) : maxScroll;
        const diff = target - scroller.scrollTop;

        if (Math.abs(diff) <= 1.5) {
          lastProgrammaticTop.current = target;
          scroller.scrollTop = target;
          const wasBottom = glidingToBottom.current;
          isProgrammaticGlide.current = false;
          glidingToBottom.current = false;
          glideTargetTop.current = null;
          if (wasBottom) {
            stick.current = true;
            setAway(false);
          }
          return;
        }

        const stepPx = Math.sign(diff) * Math.min(Math.abs(diff), Math.max(1.5, Math.abs(diff) * factor));
        const nextTop = scroller.scrollTop + stepPx;
        lastProgrammaticTop.current = nextTop;
        scroller.scrollTop = nextTop;
        glideRaf.current = window.requestAnimationFrame(step);
      };

      glideRaf.current = window.requestAnimationFrame(step);
    },
    [cancelFollow],
  );

  // Reset on session switch: stay ready to snap cleanly to the bottom (no sweep animation)
  // as soon as the session's initial messages render, keeping the existing fade-in.
  useIsomorphicLayoutEffect(() => {
    initialSnapPending.current = true;
    initialSnapUntil.current = 0;
    stick.current = true;
    setAway(false);
    cancelGlide();
  }, [sessionId, cancelGlide]);

  // Snap before paint when a switched session finishes loading its messages.
  useIsomorphicLayoutEffect(() => {
    if (initialSnapPending.current && !loading && messagesCount > 0) {
      initialSnapPending.current = false;
      initialSnapUntil.current = Date.now() + 280;
      snapToBottom();
    }
  }, [sessionId, loading, messagesCount, snapToBottom]);

  // Follow new messages / streaming / dialog changes when pinned to bottom.
  useEffect(() => {
    if (!stick.current) return;
    if (Date.now() < initialSnapUntil.current) {
      snapToBottom();
      return;
    }
    scheduleBottomSnap();
  }, [messagesCount, streaming, dialogsCount, snapToBottom, scheduleBottomSnap]);

  // Follow growing height via single-rAF coalesced bottom snap while pinned.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (!stick.current) return;
      if (Date.now() < initialSnapUntil.current) {
        snapToBottom();
        return;
      }
      scheduleBottomSnap();
    });
    ro.observe(content);
    return () => {
      ro.disconnect();
      cancelGlide();
      if (expandRaf.current && typeof window !== "undefined") {
        window.cancelAnimationFrame(expandRaf.current);
        expandRaf.current = 0;
      }
    };
  }, [snapToBottom, scheduleBottomSnap, cancelGlide]);

  const jumpToBottom = useCallback(
    (smooth = false) => {
      initialSnapPending.current = false;
      initialSnapUntil.current = 0;
      stick.current = true;
      setAway(false);
      if (smooth && !reducedRef.current) {
        startGlide({ forceSmooth: true, targetTop: null });
      } else {
        snapToBottom();
      }
    },
    [startGlide, snapToBottom],
  );

  const unpinForPrepend = useCallback(() => {
    initialSnapPending.current = false;
    initialSnapUntil.current = 0;
    stick.current = false;
    cancelGlide();
  }, [cancelGlide]);

  const notifyScrollAdjusted = useCallback((scrollTop: number) => {
    lastProgrammaticTop.current = scrollTop;
  }, []);

  const onBlockExpand = useCallback(
    (cardEl: HTMLElement | null) => {
      if (typeof window === "undefined") return;
      if (expandRaf.current) {
        window.cancelAnimationFrame(expandRaf.current);
      }
      expandRaf.current = window.requestAnimationFrame(() => {
        expandRaf.current = 0;
        const scroller = ref.current;
        if (!scroller) return;
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        if (maxScroll <= 0) return;

        if (stick.current || !cardEl) {
          jumpToBottom(true);
          return;
        }

        const scrollerRect = scroller.getBoundingClientRect();
        const cardRect = cardEl.getBoundingClientRect();
        const cardBottomInContent = cardRect.bottom - scrollerRect.top + scroller.scrollTop;
        const cardBottomToEnd = scroller.scrollHeight - cardBottomInContent;

        // If the expanded card is within the trailing viewport of the thread,
        // smoothly glide all the way to the bottom and re-pin.
        if (cardBottomToEnd <= scroller.clientHeight + 160) {
          jumpToBottom(true);
          return;
        }

        // For historical cards far above the bottom, smoothly bring the expanded body into view.
        if (cardRect.bottom > scrollerRect.bottom - 16) {
          const cardTopInContent = cardRect.top - scrollerRect.top + scroller.scrollTop;
          const desired =
            cardRect.height > scroller.clientHeight - 32
              ? cardTopInContent - 16
              : cardBottomInContent - scroller.clientHeight + 24;
          if (desired > scroller.scrollTop + 2) {
            startGlide({ forceSmooth: true, targetTop: desired });
          }
        }
      });
    },
    [jumpToBottom, startGlide],
  );

  const onWheel = useCallback(
    (e: WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
        initialSnapUntil.current = 0;
        stick.current = false;
        cancelGlide();
      }
    },
    [cancelGlide],
  );

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;

    // While a programmatic smooth glide is in flight, NEVER cancel on intermediate
    // downward frames — only cancel if the user actively pulls the scrollbar upward.
    if (isProgrammaticGlide.current || glideRaf.current !== 0) {
      if (el.scrollTop < lastProgrammaticTop.current - 6 && dist > 8) {
        initialSnapUntil.current = 0;
        cancelGlide();
        stick.current = false;
        const nextAway = dist > 200;
        setAway((prev) => (prev === nextAway ? prev : nextAway));
        lastProgrammaticTop.current = el.scrollTop;
      }
      return;
    }

    if (Date.now() < initialSnapUntil.current) {
      if (el.scrollTop < lastProgrammaticTop.current - 6 && dist > 8) {
        initialSnapUntil.current = 0;
      } else {
        return;
      }
    }

    // Any upward scrollbar drag / keyboard scroll immediately unpins without fighting the user
    // (guard with `dist > 8` so height shrinkage while pinned at the very bottom never unpins).
    if (el.scrollTop < lastProgrammaticTop.current - 6 && dist > 8) {
      cancelFollow();
      stick.current = false;
      const nextAway = dist > 200;
      setAway((prev) => (prev === nextAway ? prev : nextAway));
      lastProgrammaticTop.current = el.scrollTop;
      return;
    }

    const pinThreshold = streamingRef.current ? 64 : 120;
    const nextStick = dist < pinThreshold;
    stick.current = nextStick;
    const nextAway = dist > 200;
    setAway((prev) => (prev === nextAway ? prev : nextAway));
    lastProgrammaticTop.current = el.scrollTop;
  }, [cancelGlide, cancelFollow]);

  return {
    ref,
    contentRef,
    away,
    onScroll,
    onWheel,
    jumpToBottom,
    onBlockExpand,
    unpinForPrepend,
    notifyScrollAdjusted,
  };
}

export function ChatView({
  sessionId,
  onRenamed,
  onSessionCloned,
  onDialogActivity,
}: {
  sessionId: string;
  onRenamed: () => void;
  onSessionCloned: (id: string) => void;
  onDialogActivity?: () => void;
}) {
  const { t } = useI18n();
  const appearance = useAppearancePrefs();
  const s = usePiSession(sessionId);
  const reducedMotion = appearance.motion === "reduced";
  const smoothFollow = !reducedMotion && appearance.smoothStream;

  // Windowed/progressive settled transcript rendering: long sessions render the
  // most recent 50 settled messages first and prepend earlier chunks on demand
  // while preserving scroll position. Session-scoped state resets synchronously
  // on session switch so we never flash all 300+ rows.
  const [windowState, setWindowState] = useState<{ sessionId: string; limit: number }>(() => ({
    sessionId,
    limit: INITIAL_VISIBLE_MESSAGES,
  }));
  const visibleLimit =
    windowState.sessionId === sessionId ? windowState.limit : INITIAL_VISIBLE_MESSAGES;

  const totalBaseMessages = s.baseMessages.length;
  const windowStart = useMemo(() => {
    if (!Number.isFinite(visibleLimit) || totalBaseMessages <= visibleLimit) return 0;
    let start = Math.max(0, totalBaseMessages - visibleLimit);
    while (
      start > 0 &&
      (s.baseMessages[start] as { role?: string } | undefined)?.role === "toolResult"
    ) {
      start--;
    }
    return start;
  }, [s.baseMessages, totalBaseMessages, visibleLimit]);

  const windowedBaseMessages = useMemo(
    () => (windowStart > 0 ? s.baseMessages.slice(windowStart) : s.baseMessages),
    [s.baseMessages, windowStart],
  );

  // Only pass `toolLive` to settled `MessageList` when a settled row actually
  // owns an active tool call; otherwise keep a frozen empty map so settled rows
  // never re-render while the decoupled `StreamingDraftMessage` streams tokens.
  const settledToolLive = useMemo(() => {
    if (Object.keys(s.toolLive).length === 0) return EMPTY_TOOL_LIVE;
    for (let i = windowedBaseMessages.length - 1; i >= 0; i--) {
      if (messageHasActiveTool(windowedBaseMessages[i]!, s.toolLive)) {
        return s.toolLive;
      }
    }
    return EMPTY_TOOL_LIVE;
  }, [windowedBaseMessages, s.toolLive]);

  const {
    ref: scrollRef,
    contentRef: scrollContentRef,
    away: scrollAway,
    onScroll: handleChatScroll,
    onWheel: handleChatWheel,
    jumpToBottom,
    onBlockExpand,
    unpinForPrepend,
    notifyScrollAdjusted,
  } = useAutoScroll({
    sessionId,
    messagesCount: windowedBaseMessages.length + (s.streamingAssistant ? 1 : 0),
    loading: s.loading,
    streaming: s.streaming,
    dialogsCount: s.dialogs.length,
    smoothFollow,
    reducedMotion,
  });

  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  const loadEarlierMessages = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    }
    unpinForPrepend();
    setWindowState((prev) => {
      const current = prev.sessionId === sessionId ? prev.limit : INITIAL_VISIBLE_MESSAGES;
      return { sessionId, limit: current + LOAD_MORE_MESSAGES_STEP };
    });
  }, [scrollRef, unpinForPrepend, sessionId]);

  const loadAllMessages = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    }
    unpinForPrepend();
    setWindowState({ sessionId, limit: Number.POSITIVE_INFINITY });
  }, [scrollRef, unpinForPrepend, sessionId]);

  useIsomorphicLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    if (!anchor) return;
    prependAnchorRef.current = null;
    const el = scrollRef.current;
    if (!el) return;
    const delta = el.scrollHeight - anchor.scrollHeight;
    if (delta > 0) {
      const nextTop = anchor.scrollTop + delta;
      el.scrollTop = nextTop;
      notifyScrollAdjusted(nextTop);
    }
  }, [sessionId, windowStart, scrollRef, notifyScrollAdjusted]);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [showCmds, setShowCmds] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showAuditExport, setShowAuditExport] = useState(false);
  const [auditIncludeTree, setAuditIncludeTree] = useState(true);
  const [auditIncludeArtifacts, setAuditIncludeArtifacts] = useState(true);
  const [auditIncludeDatasheets, setAuditIncludeDatasheets] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [aborting, setAborting] = useState(false);
  const abortingRef = useRef(false);
  const onDialogActivityRef = useRef(onDialogActivity);
  useEffect(() => {
    onDialogActivityRef.current = onDialogActivity;
  });

  const dialogSig = s.dialogs.map((d) => d.id).join(",");
  const prevDialogSigRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevDialogSigRef.current;
    prevDialogSigRef.current = dialogSig;
    if (prev !== null && prev !== dialogSig) {
      onDialogActivityRef.current?.();
    }
  }, [dialogSig]);

  useEffect(() => {
    abortingRef.current = false;
    setAborting(false);
  }, [sessionId]);

  useEffect(() => {
    if (!s.streaming && abortingRef.current) {
      abortingRef.current = false;
      setAborting(false);
    }
  }, [s.streaming]);

  const send = async (text: string, images: OutgoingImage[], mode: "direct" | "steer" | "follow_up") => {
    const payload =
      mode === "direct"
        ? { message: text, images: images.length ? images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })) : undefined }
        : { message: text, images: images.length ? images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })) : undefined, mode };
    const errText = (err: unknown) =>
      err instanceof ClientError ? err.message : err instanceof Error ? err.message : String(err);
    try {
      await pinion.sessions.prompt(sessionId, payload);
    } catch (err) {
      // Agent busy without queue mode -> retry automatically as steer.
      if (mode === "direct") {
        try {
          await pinion.sessions.prompt(sessionId, { ...payload, streamingBehavior: "steer" });
        } catch (retryErr) {
          s.pushToast("error", errText(retryErr) || "Failed to send");
        }
      } else {
        s.pushToast("error", errText(err) || "Failed to send");
      }
    }
    // Belt-and-suspenders: show the accepted user message promptly even if
    // the SSE stream hiccups (stream events will reconcile right after).
    setTimeout(() => void s.refreshMessages(), 800);
    jumpToBottom();
  };

  const control = async (action: string, extra?: Record<string, unknown>) => {
    setBusy(action);
    try {
      const r = await pinion.sessions.control(sessionId, { action, ...extra });
      if (action === "compact") s.pushToast("info", "Compaction requested.");
      if (action === "clear_queue") void s.refreshMessages();
      return r;
    } catch (err) {
      s.pushToast(
        "error",
        err instanceof ClientError ? err.message : `${action} failed`,
      );
      return null;
    } finally {
      setBusy(null);
    }
  };

  const handleAbort = async () => {
    const force = abortingRef.current;
    abortingRef.current = true;
    setAborting(true);
    try {
      await pinion.sessions.control(sessionId, force ? { action: "abort", force: true } : { action: "abort" });
      s.reconcileStopped();
    } catch (err) {
      s.pushToast(
        "error",
        err instanceof ClientError ? err.message : "abort failed",
      );
    } finally {
      abortingRef.current = false;
      setAborting(false);
    }
  };

  const pickModel = async (m: PiModel) => {
    try {
      await pinion.sessions.setModel(sessionId, { provider: m.provider, modelId: m.id });
      s.pushToast("info", `Model → ${String(m.provider ?? "")}/${m.id}`);
      void s.refreshStats();
    } catch (err) {
      s.pushToast(
        "error",
        err instanceof ClientError ? err.message : "Model switch failed",
      );
    }
  };

  const pickThinking = async (level: string) => {
    try {
      await pinion.sessions.setThinkingLevel(sessionId, level);
      void s.refreshStats();
    } catch (err) {
      s.pushToast(
        "error",
        err instanceof ClientError ? err.message : "Thinking switch failed",
      );
    }
  };

  const saveName = async () => {
    if (!nameDraft.trim()) {
      setEditingName(false);
      return;
    }
    try {
      await pinion.sessions.rename(sessionId, nameDraft.trim());
      s.setMeta((m) => (m ? { ...m, name: nameDraft.trim() } : m));
      onRenamed();
    } catch (err) {
      s.pushToast(
        "error",
        err instanceof ClientError ? err.message : "Rename failed",
      );
    }
    setEditingName(false);
  };

  const copyLast = () => {
    const last = [...s.baseMessages].reverse().find((m) => m.role === "assistant");
    const t = last
      ? ((last as { content?: Array<{ type?: string; text?: string }> }).content ?? [])
          .filter((b) => b.type === "text")
          .map((b) => b.text ?? "")
          .join("")
      : "";
    if (t) void navigator.clipboard.writeText(t);
  };

  const exportHtml = async () => {
    const r = await control("export_html");
    if (!r) return;
    // The control plane stages the export in the OS temp dir; pull it down
    // from the same-origin download route (attachment, so the page stays put).
    triggerDownload(exportDownloadUrl(sessionId), exportFileName(sessionId));
    s.pushToast("info", "Export downloaded.");
  };

  const downloadAuditBundle = (format: AuditExportFormat) => {
    const url = sessionAuditExportUrl(sessionId, {
      format,
      scope: auditIncludeTree ? "tree" : "single",
      includeArtifacts: auditIncludeArtifacts,
      includeMedia: auditIncludeArtifacts,
      includeDatasheets: auditIncludeDatasheets,
    });
    const ext = format === "zip" ? "zip" : format === "html" ? "html" : "json";
    triggerDownload(url, `eda-audit-${sessionId}.${ext}`);
    setShowAuditExport(false);
    s.pushToast(
      "info",
      format === "zip"
        ? "正在下载可审计复现包 (.zip)…"
        : format === "html"
          ? "正在下载离线审计报告 (.html)…"
          : "正在下载结构化操作时间线 (.json)…",
    );
  };

  const lifecycle = async (op: string, extra?: Record<string, unknown>) => {
    setBusy(op);
    try {
      const data = await pinion.sessions.lifecycle(sessionId, { op, ...extra });
      if (op === "clone" && data.clonedSession?.id) {
        onSessionCloned(data.clonedSession.id);
      } else {
        if (op === "rewind") {
          s.reconcileStopped();
          if (data.rewound) {
            s.pushToast(
              "info",
              `已回退 ${data.rewound.removedCount} 条记录，保留 ${data.rewound.keptCount} 条（已自动备份）`,
            );
          }
        }
        void s.reload();
        void s.refreshMessages();
      }
    } catch (err) {
      s.pushToast(
        "error",
        err instanceof ClientError ? err.message : `${op} failed`,
      );
    } finally {
      setBusy(null);
    }
  };

  const rewindStateRef = useRef({
    streaming: s.streaming,
    compacting: s.compacting,
    busy,
    lifecycle,
  });
  useEffect(() => {
    rewindStateRef.current = {
      streaming: s.streaming,
      compacting: s.compacting,
      busy,
      lifecycle,
    };
  });

  const rewindMessage = useCallback(
    (
      index: number,
      message: AgentMessage,
      mode: "before" | "error_recovery" = "before",
    ) => {
      const cur = rewindStateRef.current;
      if (cur.streaming || cur.compacting || cur.busy) return;
      const role = (message as { role?: string }).role;
      const ts = (message as { timestamp?: number }).timestamp;
      const promptText =
        mode === "error_recovery"
          ? "确认回退这条错误记录？（若由紧邻的前一条损坏工具结果导致，会一并清理；原记录自动留存备份）"
          : "确认将会话回退到此消息之前？（该消息及后续所有记录将被移除，原记录自动留存备份）";
      if (typeof window !== "undefined" && !window.confirm(promptText)) return;
      void cur.lifecycle("rewind", {
        keepCount: index,
        ...(typeof ts === "number" ? { targetTimestamp: ts } : {}),
        ...(typeof role === "string" ? { targetRole: role } : {}),
        mode,
      });
    },
    [],
  );

  const rewindLastStep = () => {
    if (s.streaming || s.compacting || busy) return;
    const list = s.baseMessages;
    for (let i = list.length - 1; i >= 0; i--) {
      const role = (list[i] as { role?: string }).role;
      if (role === "assistant" || role === "user") {
        const isErr =
          role === "assistant" &&
          (list[i] as { stopReason?: string }).stopReason === "error";
        rewindMessage(i, list[i], isErr ? "error_recovery" : "before");
        return;
      }
    }
    s.pushToast("info", "当前没有可回退的消息");
  };

  const stats = s.stats;
  const tokens = stats?.tokens as Usage | undefined;
  const cost = typeof stats?.cost === "number" ? stats.cost : (stats?.cost as { total?: number } | undefined)?.total;
  const costValue = typeof cost === "number" ? cost : null;
  const ctx = stats?.contextUsage as { percent?: number | null; tokens?: number | null; contextWindow?: number | null } | null | undefined;
  // While asleep there is no live state — fall back to the model persisted on
  // the session row so the picker still shows what it will resume with.
  const currentModel =
    (s.state?.model as PiModel | null | undefined) ??
    (s.meta?.modelId
      ? ({ id: s.meta.modelId, provider: s.meta.provider ?? undefined } as PiModel)
      : null);

  const onMenuAction = (action: MobileAction) => {
    setShowMenu(false);
    switch (action) {
      case "commands":
        setShowCmds((v) => !v);
        break;
      case "compact":
        void control("compact");
        break;
      case "copy":
        copyLast();
        break;
      case "export":
        void exportHtml();
        break;
      case "audit_export":
        downloadAuditBundle("zip");
        break;
      case "clear":
        void control("clear_queue");
        break;
    }
  };

  const liveToolName = (() => {
    const entries = Object.values(s.toolLive);
    return entries.length > 0 ? entries[entries.length - 1]?.name ?? null : null;
  })();

  const isThinkingTail = (() => {
    if (!s.streaming || liveToolName) return false;
    const last = (s.streamingAssistant ?? s.baseMessages[s.baseMessages.length - 1]) as
      | { role?: string; content?: Array<{ type?: string }> }
      | undefined;
    if (!last || last.role !== "assistant" || !Array.isArray(last.content)) return false;
    const blocks = last.content;
    return blocks.length > 0 && blocks[blocks.length - 1]?.type === "thinking";
  })();

  const workingStatus = s.compacting
    ? t("chat.workingCompacting")
    : liveToolName
      ? t("chat.workingTool", { tool: liveToolName })
      : isThinkingTail
        ? t("chat.workingThinking")
        : t("chat.workingDefault");

  return (
    <div className="chat-canvas relative flex h-full min-w-0 flex-1 flex-col">
      {/* Header */}
      {/* `relative z-20` matters: the header's backdrop-blur makes it a stacking
          context, so without a positive z-index the z-50 overflow menu is
          trapped beneath .fade-up message rows (fill-mode `both` keeps
          translateY(0), which leaves each row a z-index:0 stacking context).
          Stay below the mobile drawer scrim (z-30). */}
      <header className="glass-chrome relative z-20 flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5 sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          {s.meta && <HeaderDomainPill domain={inferSessionDomain(s.meta)} />}
          <HeaderRolePill role={s.meta?.agentRole} />
          {editingName ? (
            <input
              autoFocus
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => void saveName()}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveName();
                if (e.key === "Escape") setEditingName(false);
              }}
              className="w-56 rounded-lg border border-line-focus bg-panel px-2.5 py-1 text-[13.5px] font-medium focus:outline-none focus:ring-2 focus:ring-accent/15"
            />
          ) : (
            <button
              onClick={() => {
                setNameDraft(s.meta?.name ?? "");
                setEditingName(true);
              }}
              className="group flex min-w-0 items-center gap-1.5 rounded-lg px-1 py-0.5 -ml-1 transition hover:bg-raised/60"
              title="Rename session"
            >
              <h1 className="truncate text-[14.5px] font-semibold tracking-tight text-fg">
                {s.meta?.name ?? "…"}
              </h1>
              <Pencil size={12} className="shrink-0 text-fg-subtle opacity-0 transition group-hover:opacity-100" />
            </button>
          )}
          {s.meta?.targetPage && (
            <span className="hidden shrink-0 items-center rounded-md border border-line/80 bg-app px-2 py-0.5 font-mono text-[11px] font-medium text-fg-muted sm:inline-flex">
              {s.meta.targetPage}
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          {s.meta && inferSessionDomain(s.meta) === "pcb" && (
            <a
              href="/pcb-layout"
              target="_blank"
              rel="noopener noreferrer"
              title={t("sidebar.openPcbLayout")}
              className="btn-press hidden items-center gap-1.5 rounded-xl border border-success/30 bg-success/10 px-2.5 py-1 text-[11.5px] font-medium text-success transition hover:bg-success/20 sm:inline-flex"
            >
              <Layers size={13} />
              <span>{t("sidebar.openPcbLayout")}</span>
            </a>
          )}
          {/* Mobile overflow menu */}
          <div className="relative md:hidden">
            <HeaderBtn title="More actions" onClick={() => setShowMenu((v) => !v)} active={showMenu}>
              <MoreHorizontal size={15} />
            </HeaderBtn>
            {showMenu && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setShowMenu(false)} />
                <MobileActionsMenu
                  onSelect={onMenuAction}
                  className="absolute right-0 top-full z-50 mt-1.5 w-52"
                />
              </>
            )}
          </div>

          {/* Full action row: tablet and up. The commands panel contains the
              slash-command list *and* the fork/clone buttons, so it has one
              entry point — two icons for one panel read as toolbar soup. */}
          <div className="glass-pill hidden items-center gap-0.5 rounded-xl border p-0.5 md:flex">
          <HeaderBtn
            title="Compact context"
            onClick={() => void control("compact")}
            loading={busy === "compact" || s.compacting}
          >
            <Shrink size={14} />
          </HeaderBtn>
          <HeaderBtn title="Copy last assistant message" onClick={copyLast}>
            <Copy size={14} />
          </HeaderBtn>
          <HeaderBtn
            title="Export session to HTML"
            onClick={() => void exportHtml()}
            loading={busy === "export_html"}
          >
            <Download size={14} />
          </HeaderBtn>
          <div className="relative">
            <HeaderBtn
              title="导出可审计复现包 (.zip / .html / .json)"
              onClick={() => setShowAuditExport((v) => !v)}
              active={showAuditExport}
            >
              <Archive size={14} />
            </HeaderBtn>
            {showAuditExport && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setShowAuditExport(false)} />
                <div className="panel-pop glass-popover absolute right-0 top-full z-50 mt-2 w-72 rounded-2xl border p-3 shadow-xl">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-fg">
                    <ShieldCheck size={14} className="text-success" />
                    <span>可审计 · 可复现导出</span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-fg-subtle">
                    含 SHA-256 校验清单、实板操作哈希链、重放计划与离线报告（无需启动 Pi）。
                  </p>
                  <div className="mt-2.5 space-y-1.5 rounded-xl border border-line/80 bg-app/60 px-2.5 py-2 text-[11.5px] text-fg-secondary">
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={auditIncludeTree}
                        onChange={(e) => setAuditIncludeTree(e.target.checked)}
                        className="accent-accent"
                      />
                      <span>包含全部关联子会话树</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={auditIncludeArtifacts}
                        onChange={(e) => setAuditIncludeArtifacts(e.target.checked)}
                        className="accent-accent"
                      />
                      <span>包含工程产物与渲染图 (.eda-agent)</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-fg-subtle">
                      <input
                        type="checkbox"
                        checked={auditIncludeDatasheets}
                        onChange={(e) => setAuditIncludeDatasheets(e.target.checked)}
                        className="accent-accent"
                      />
                      <span>附带手册 PDF（体积较大）</span>
                    </label>
                  </div>
                  <div className="mt-2.5 space-y-1">
                    <button
                      type="button"
                      onClick={() => downloadAuditBundle("zip")}
                      className="btn-press flex w-full items-center justify-between rounded-xl border border-accent/40 bg-accent/15 px-3 py-2 text-left text-[12px] font-medium text-fg transition hover:bg-accent/25"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Archive size={13} className="text-accent" />
                        审计复现包 (.zip)
                      </span>
                      <span className="font-mono text-[10px] text-accent">推荐</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadAuditBundle("html")}
                      className="btn-press flex w-full items-center gap-2 rounded-xl border border-line/80 bg-panel/70 px-3 py-1.5 text-left text-[12px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                    >
                      <FileText size={13} className="text-fg-subtle" />
                      <span>离线交互审计报告 (.html)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadAuditBundle("json")}
                      className="btn-press flex w-full items-center gap-2 rounded-xl border border-line/80 bg-panel/70 px-3 py-1.5 text-left text-[12px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                    >
                      <FileJson size={13} className="text-fg-subtle" />
                      <span>结构化操作时间线 (.json)</span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
          <HeaderBtn title="Clear queued messages" onClick={() => void control("clear_queue")}>
            <Eraser size={14} />
          </HeaderBtn>
          <HeaderBtn title="Commands & session options (fork, clone)" onClick={() => setShowCmds((v) => !v)} active={showCmds}>
            <GitFork size={14} />
          </HeaderBtn>
          </div>
        </div>

        {showCmds && (
          <div className="expand-reveal basis-full">
            <div className="glass-popover mb-2 rounded-2xl border p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-fg-subtle">
                  Slash commands ({s.commands.length})
                </span>
                <div className="flex gap-1.5">
                  <MiniBtn
                    onClick={() => rewindLastStep()}
                    loading={busy === "rewind"}
                  >
                    回退上一步
                  </MiniBtn>
                  <MiniBtn onClick={() => void lifecycle("clone")} loading={busy === "clone"}>
                    Clone branch
                  </MiniBtn>
                </div>
              </div>
              {s.commands.length === 0 ? (
                <p className="text-[12px] text-fg-subtle">No extension commands, prompts or skills found.</p>
              ) : (
                <div className="grid max-h-40 gap-1 overflow-y-auto sm:grid-cols-2">
                  {s.commands.map((c) => (
                    <button
                      key={`${c.source}:${c.name}`}
                      onClick={() => {
                        void send(`/${c.name} `, [], "direct");
                        setShowCmds(false);
                      }}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-raised"
                      title={c.description ?? c.name}
                    >
                      <code className="shrink-0 font-mono text-[11.5px] text-accent">/{truncate(c.name, 28)}</code>
                      <span className="truncate text-[11.5px] text-fg-subtle">{c.description ?? c.source}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

      </header>

      {/* Messages */}
      <div
        ref={scrollRef}
        onScroll={handleChatScroll}
        onWheel={handleChatWheel}
        className="flex-1 overflow-y-auto"
      >
        <div
          ref={scrollContentRef}
          className="chat-transcript mx-auto max-w-[880px] space-y-6 px-4 py-7 sm:px-7"
        >
          {s.loading && s.baseMessages.length === 0 && !s.streamingAssistant ? (
            <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-fg-subtle">
              <Loader2 size={15} className="animate-spin" /> Loading session…
            </div>
          ) : s.baseMessages.length === 0 && !s.streamingAssistant && !s.streaming ? (
            <EmptyState
              cwd={s.meta?.cwd}
              modelLabel={
                s.state?.model
                  ? `${(s.state.model as PiModel).provider ?? ""}/${(s.state.model as PiModel).id}`
                  : undefined
              }
              onExample={(t) => void send(t, [], "direct")}
            />
          ) : (
            <>
              {windowStart > 0 && (
                <div className="flex flex-wrap items-center justify-center gap-2 py-1">
                  <button
                    type="button"
                    onClick={loadEarlierMessages}
                    className="btn-press inline-flex items-center gap-1.5 rounded-full border border-line-strong/80 bg-panel/85 px-3.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:border-accent/50 hover:bg-raised hover:text-fg"
                  >
                    {t("chat.loadEarlier", { count: windowStart })}
                  </button>
                  {windowStart > LOAD_MORE_MESSAGES_STEP && (
                    <button
                      type="button"
                      onClick={loadAllMessages}
                      className="btn-press inline-flex items-center rounded-full border border-line/70 bg-app/70 px-3 py-1.5 text-[11px] text-fg-subtle transition hover:border-line-strong hover:text-fg-secondary"
                    >
                      {t("chat.loadAll")}
                    </button>
                  )}
                </div>
              )}
              <MessageList
                messages={windowedBaseMessages}
                sessionId={sessionId}
                indexOffset={windowStart}
                totalCount={totalBaseMessages}
                toolResults={s.toolResults}
                toolLive={settledToolLive}
                streaming={false}
                canRewind={!s.streaming && !s.compacting && !busy}
                onRewindMessage={rewindMessage}
                onBlockExpand={onBlockExpand}
              />
              {s.streamingAssistant && (
                <StreamingDraftMessage
                  message={s.streamingAssistant}
                  toolResults={s.toolResults}
                  toolLive={s.toolLive}
                  onBlockExpand={onBlockExpand}
                />
              )}
            </>
          )}
          {(s.streaming || s.compacting) && (
            <div className="fade-up glass-pill inline-flex items-center gap-2.5 rounded-full border border-accent/30 px-3.5 py-1.5 text-[12px] font-medium text-fg-muted">
              <span className="claude-orbit" aria-hidden="true">
                <span />
                <span />
                <span />
                <span />
              </span>
              <span key={workingStatus} className="status-swap-in text-shimmer-sweep">
                {workingStatus}
              </span>
              {(s.queue.steering.length > 0 || s.queue.followUp.length > 0) && (
                <span className="rounded-full bg-raised/90 px-1.5 py-px font-mono text-[10.5px] text-fg-subtle">
                  {s.queue.steering.length + s.queue.followUp.length} queued
                </span>
              )}
            </div>
          )}
          {!s.streaming && !s.compacting && s.lastTurnMs != null && (
            <p className="font-mono text-[11px] tabular-nums text-fg-faint">
              Completed in {formatDuration(s.lastTurnMs)}
            </p>
          )}
        </div>
      </div>

      {/* Composer + non-blocking docked extension decision card */}
      <div className="chat-bottom-veil relative shrink-0 px-4 pb-3 pt-2 sm:px-6 sm:pb-4">
        {scrollAway && (s.baseMessages.length > 0 || Boolean(s.streamingAssistant)) && (
          <div className="pointer-events-none absolute inset-x-0 -top-11 z-20 flex justify-center">
            <button
              type="button"
              onClick={() => jumpToBottom(true)}
              className="follow-pill-in glass-pill btn-press pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-line-strong/80 px-3 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:border-accent/50 hover:text-fg"
            >
              <ArrowDown size={12.5} className="text-accent" />
              <span>{t("chat.scrollToBottom")}</span>
            </button>
          </div>
        )}
        <div className="mx-auto max-w-[880px]">
          {s.dialogs[0] && (
            <DialogModal
              key={s.dialogs[0].id}
              dialog={s.dialogs[0]}
              totalCount={s.dialogs.length}
              onAnswer={(id, p) => {
                void s.answerDialog(id, p).then(() => onDialogActivityRef.current?.());
              }}
              onPauseAfk={(id) => {
                void s.pauseDialogAfk(id);
              }}
            />
          )}
          <Composer
            streaming={s.streaming}
            aborting={aborting}
            compacting={s.compacting}
            queueCounts={{ steering: s.queue.steering.length, followUp: s.queue.followUp.length }}
            commands={s.commands}
            sessionId={sessionId}
            onIntent={() => void s.ensureProcess()}
            onSend={(t, imgs, mode) => void send(t, imgs, mode)}
            onAbort={() => void handleAbort()}
            footerControls={
              <>
                <ModelPicker
                  models={s.models}
                  current={currentModel}
                  thinkingLevels={s.thinkingLevels}
                  currentThinking={s.state?.thinkingLevel ?? s.meta?.thinkingLevel}
                  onOpen={() => void s.loadModels()}
                  onPick={(m) => void pickModel(m)}
                  onThinking={(lv) => void pickThinking(lv)}
                />
              </>
            }
          />
          {/* Usage ledger, centred under the input it belongs to. */}
          {s.stats && (
            <div className="mt-2 flex justify-center text-[11px] text-fg-subtle">
              <UsageStrip
                tokens={tokens}
                cost={costValue}
                ctx={ctx}
                messages={stats?.totalMessages ?? null}
                toolCalls={stats?.toolCalls ?? null}
              />
            </div>
          )}
        </div>
      </div>

      <Toasts toasts={s.toasts} onDismiss={s.dismissToast} />
    </div>
  );
}

/**
 * Hand a same-origin URL to the browser's download manager. The endpoint
 * answers with `Content-Disposition: attachment`, so the page is not left.
 */
function triggerDownload(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function HeaderDomainPill({ domain }: { domain: DesignDomain }) {
  const isPcb = domain === "pcb";
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wider",
        isPcb
          ? "border-success/35 bg-success/12 text-success"
          : "border-info/30 bg-info/10 text-info",
      )}
    >
      {isPcb ? <CircuitBoard size={10.5} /> : <FileCode2 size={10.5} />}
      {isPcb ? "PCB" : "SCH"}
    </span>
  );
}

function HeaderRolePill({ role }: { role?: string | null }) {
  const { t } = useI18n();
  if (!role || role === "general") return null;
  const map: Record<string, { label: string; cls: string }> = {
    orchestrator: { label: t("sidebar.roleOrchestrator"), cls: "border-accent/25 bg-accent/10 text-accent" },
    selection: { label: t("sidebar.roleSelection"), cls: "border-warning/30 bg-warning/10 text-warning" },
    script: { label: t("sidebar.roleScript"), cls: "border-success/30 bg-success/10 text-success" },
    audit: { label: t("sidebar.roleAudit"), cls: "border-info/30 bg-info/10 text-info" },
    pcb_handoff: { label: t("sidebar.rolePcbHandoff"), cls: "border-info/30 bg-info/10 text-info" },
    pcb_floorplan: { label: t("sidebar.rolePcbFloorplan"), cls: "border-accent/25 bg-accent/10 text-accent" },
    pcb_layout: { label: t("sidebar.rolePcbLayout"), cls: "border-success/30 bg-success/10 text-success" },
    pcb_review: { label: t("sidebar.rolePcbReview"), cls: "border-warning/30 bg-warning/10 text-warning" },
    pcb_silkscreen: { label: t("sidebar.rolePcbSilkscreen"), cls: "border-info/30 bg-info/10 text-info" },
    pcb_orchestrator: { label: t("sidebar.rolePcbFloorplan"), cls: "border-accent/25 bg-accent/10 text-accent" },
    pcb_route: { label: t("sidebar.rolePcbLayout"), cls: "border-success/30 bg-success/10 text-success" },
  };
  const meta = map[role];
  if (!meta) return null;
  return (
    <span
      className={cn(
        "shrink-0 rounded-md border px-1.5 py-0.5 text-[10.5px] font-semibold tracking-wide",
        meta.cls,
      )}
    >
      {meta.label}
    </span>
  );
}

function HeaderBtn({
  children,
  title,
  onClick,
  active,
  loading,
}: {
  children: React.ReactNode;
  title: string;
  onClick: () => void;
  active?: boolean;
  loading?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      className={cn(
        "rounded-lg p-1.5 transition",
        active
          ? "bg-panel text-fg shadow-[0_1px_2px_var(--pinion-shadow-color)]"
          : "text-fg-muted hover:bg-panel/80 hover:text-fg",
      )}
    >
      {loading ? <Loader2 size={14} className="animate-spin" /> : children}
    </button>
  );
}

function MiniBtn({
  children,
  onClick,
  loading,
}: {
  children: React.ReactNode;
  onClick: () => void;
  loading?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={loading}
      className="flex items-center gap-1.5 rounded-lg border border-line-strong bg-raised/60 px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-active disabled:opacity-50"
    >
      {loading && <Loader2 size={11} className="animate-spin" />}
      {children}
    </button>
  );
}

function EmptyState({
  cwd,
  modelLabel,
  onExample,
}: {
  cwd?: string;
  modelLabel?: string;
  onExample: (t: string) => void;
}) {
  const { t } = useI18n();
  const examples = [t("chat.hint1"), t("chat.hint2"), t("chat.hint3")];
  return (
    <div className="py-14 text-center">
      <div className="glass-card empty-float mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-accent/30 shadow-[0_12px_32px_-12px_var(--pinion-accent)]">
        <Sparkles size={22} className="text-accent" />
      </div>
      <h2 className="greet-rise text-[20px] font-semibold tracking-tight text-fg">
        {t("chat.emptyTitle")}
      </h2>
      <p
        style={{ animationDelay: "70ms" }}
        className="greet-rise mx-auto mt-1.5 max-w-md text-[12.5px] leading-relaxed text-fg-subtle"
      >
        {t("chat.emptyDesc")} <span className="font-mono text-fg-muted">{truncate(cwd ?? "", 56)}</span>
        {modelLabel && (
          <>
            {" "}· <span className="font-mono text-fg-muted">{modelLabel}</span>
          </>
        )}
      </p>
      <div className="mx-auto mt-7 grid max-w-xl gap-2.5">
        {examples.map((e, idx) => (
          <button
            key={e}
            data-glass-glare=""
            onClick={() => onExample(e)}
            style={{ animationDelay: `${130 + idx * 70}ms` }}
            className="greet-rise glass-card btn-press group flex items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-left text-[13px] text-fg-secondary transition duration-200 hover:-translate-y-0.5 hover:border-accent/45 hover:text-fg"
          >
            <span>{e}</span>
            <span className="text-fg-faint transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-accent">
              →
            </span>
          </button>
        ))}
      </div>
      <p
        style={{ animationDelay: "340ms" }}
        className="greet-rise mt-6 flex items-center justify-center gap-1 text-[11px] text-fg-faint"
      >
        Tip: type <code className="rounded bg-raised/80 px-1.5 py-0.5 font-mono text-fg-muted">/&lt;tab&gt;</code> via the
        <ChevronDown size={10} className="inline" /> button above for skills & prompts
      </p>
    </div>
  );
}
