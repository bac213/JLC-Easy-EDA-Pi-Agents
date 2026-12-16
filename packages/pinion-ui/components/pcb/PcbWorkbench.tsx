"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Cpu, FlaskConical, LoaderCircle, RefreshCw, Sparkles, X } from "lucide-react";
import { pinion } from "@/lib/client";
import {
  agentEditLabel,
  chooseReview,
  ownershipRows,
  trialChoices,
  type AgentReport,
  type Approval,
  type ChatPcbProposalItem,
  type Choice,
  type PcbLayoutSessionState,
  type PlacementEdit,
  type Review,
  type Session,
} from "@/lib/eda/pcb-layout";
import { createOfflinePcbDemoBundle, type PcbDemoBundle } from "@/lib/eda/pcb-demo-fixture";
import {
  buildTransactionManifest,
  DEFAULT_PCB_LAYERS,
  deriveCircuitEvidence,
  deriveConstraints,
  formatTicketRemaining,
  type PcbInspectorTab,
  type PcbCopperPreview,
  type PcbLayerKey,
  type PcbLayerVisibility,
} from "@/lib/eda/pcb-workbench";
import { deriveWorkbenchStepGuide } from "@/lib/eda/pcb-workflow";
import { PcbCanvas } from "./PcbCanvas";
import { PcbHeader } from "./PcbHeader";
import { PcbInspector } from "./PcbInspector";
import { PcbStepGuideStrip } from "./PcbStepGuideStrip";
import { PcbTransactionFooter } from "./PcbTransactionFooter";
import "./pcb-workbench.css";

const layout = pinion.eda.pcbLayout;

type Stage =
  | "reading"
  | "choose"
  | "ready"
  | "writing"
  | "done"
  | "error"
  | "expired"
  | "cancelled";

type TrialJob = { autoShow: boolean; ticket: string; id?: string };

export function PcbWorkbench({ initialDemo = false }: { initialDemo?: boolean }) {
  const [windows, setWindows] = useState<Session[]>([]);
  const [session, setSession] = useState("");
  const [stage, setStage] = useState<Stage>("reading");
  const [message, setMessage] = useState("");
  const [approval, setApproval] = useState<Approval | null>(null);
  const [active, highlight] = useState("");
  const [net, focusNet] = useState("");
  const [choice, setChoice] = useState<Choice>("best");
  const [viewId, newView] = useState(0);
  const [hover, setHover] = useState<{ source: Review; candidate: Review }>();
  const [agent, setAgent] = useState<{
    source: Review;
    report?: AgentReport;
    error?: string;
    show?: boolean;
    selected?: number;
  }>();
  const [panel, setPanel] = useState<PcbInspectorTab>("plan");
  const [layoutMode, setLayoutMode] = useState<"relaxed" | "compact">("relaxed");
  const [adoptedAgentPlan, setAdoptedAgentPlan] = useState(false);
  const [layers, setLayers] = useState<PcbLayerVisibility>(DEFAULT_PCB_LAYERS);
  const [lockedRefs, setLockedRefs] = useState<string[]>([]);
  const [demoBundle, setDemoBundle] = useState<PcbDemoBundle | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [previous, setPrevious] = useState<{ before: Review; after: Review }>();
  const [patch, setPatch] = useState<{
    source: Review; data?: PcbCopperPreview; error?: string;
  }>();
  const [chatProposals, setChatProposals] = useState<ChatPcbProposalItem[]>([]);
  const [layoutSession, setLayoutSession] = useState<PcbLayoutSessionState | null>(null);
  const [combinedReceipt, setCombinedReceipt] = useState<{ count: number; addedTracks: number; addedVias?: number } | null>(null);

  const shell = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const started = useRef(false);
  const agentJob = useRef<TrialJob | null>(null);
  const mountedRef = useRef(true);
  const syncedFinishedSession = useRef("");

  const isDemo = demoBundle !== null;
  const loading = stage === "reading" || stage === "writing";
  const scope = approval?.scope;
  const links = useMemo(() => ownershipRows(scope?.links ?? []), [scope?.links]);
  const included = useMemo(() => links.filter((l) => l.active).length, [links]);
  const base = approval ? chooseReview(approval, choice) : undefined;
  const advice =
    agent?.source === base && stage === "ready" && panel === "plan" ? agent : undefined;
  const report = advice?.report;
  const selected = advice?.selected ?? 0;
  const proposal = trialChoices(report)[selected];
  const trial = advice?.show && proposal ? proposal.review : undefined;
  const review = trial ?? base;
  const details = hover && hover.source === review ? hover.candidate : review;
  const turns = review?.moves.filter((m) => m.to !== undefined).length ?? 0;

  const extras = demoBundle?.extras;
  const routing = panel === "routes";
  const wantsCopper = routing || layers.proposedCopper;
  const pendingAdvice = agent?.source === base && agent?.show && agent.report?.proposed;
  const activeTicket = stage === "ready" && !isDemo && !pendingAdvice && base?.moves.length
    ? approval?.ticket : null;
  const ticket = wantsCopper ? activeTicket : null;
  // Preserve verified copper preview across tab switches as long as the underlying `base` plan is unchanged.
  const live = activeTicket && patch?.source === base ? patch : undefined;
  const copperLoading = Boolean(wantsCopper && ticket && !live?.data && !live?.error);
  const copperSegments = useMemo(() => extras?.copperSegments ?? live?.data?.segments ?? [], [extras, live]);
  const copperVias = useMemo(() => live?.data?.vias ?? [], [live]);
  const copperMessage = !wantsCopper || isDemo || live?.data ? undefined
    : pendingAdvice ? "请回到「2. 摆件」，先采纳建议或保留原案，再预览走线。"
    : !ticket ? "需要有效的摆件预览，请核对选区和票据。"
    : live?.error ?? "正在通过 Rust 3D 网格核验走线与过孔…";
  useEffect(() => {
    if (!ticket || !base) return;
    if (patch?.source === base && (patch.data || patch.error)) return;
    let active = true;
    void layout.copper(ticket, choice).then(
      data => { if (active) setPatch({ source: base, data }); },
      error => { if (active) setPatch({ source: base, error: error instanceof Error ? error.message : "补线复核失败" }); },
    );
    return () => { active = false; };
  }, [ticket, base, choice, patch]);
  const evidence = useMemo(
    () => (review ? deriveCircuitEvidence(review, scope, extras?.evidence ?? approval?.briefEvidence) : []),
    [review, scope, extras, approval?.briefEvidence],
  );
  const agentLocks = useMemo(
    () => [...new Set([...lockedRefs, ...(approval?.historyLocks ?? [])])]
      .filter((ref) => base?.moves.some((m) => m.ref === ref)),
    [lockedRefs, approval, base],
  );
  const constraints = useMemo(
    () => (review ? deriveConstraints(review, agentLocks, extras?.constraints, approval?.persistedConstraints) : []),
    [review, agentLocks, extras, approval?.persistedConstraints],
  );
  const activeChatProposals = useMemo(
    () =>
      !isDemo && review
        ? chatProposals.filter(
            (p) =>
              p.kind === "trial_edit" &&
              Boolean(p.edit) &&
              p.anchorRef.toUpperCase() === review.anchor.ref.toUpperCase(),
          )
        : [],
    [chatProposals, isDemo, review],
  );
  const countdown = useMemo(
    () => formatTicketRemaining(approval?.expires, now, isDemo),
    [approval?.expires, now, isDemo],
  );
  const manifest = useMemo(
    () =>
      buildTransactionManifest({
        approval,
        review,
        copperSegments,
        copperVias,
        copperDigest: live?.data?.copperDigest,
        stage,
        trial: Boolean(trial),
        isDemo,
        routing: copperLoading,
      }),
    [approval, review, copperSegments, copperVias, live, stage, trial, isDemo, copperLoading],
  );
  const planSourceLabel = isDemo
    ? "离线演示"
    : adoptedAgentPlan
      ? "已采纳 Agent 方案"
      : (approval?.editDepth ?? 0) > 0
        ? "已手动微调"
        : (approval?.layoutMode ?? layoutMode) === "relaxed"
          ? "宽松算法初稿"
          : "紧凑算法初稿";
  const canRebind = Boolean(
    stage === "error" &&
      !isDemo &&
      approval?.ticket &&
      review?.moves.length &&
      now < approval.expires &&
      (message.includes("未写入") || message.includes("已整组回滚并核验")),
  );
  const readyProposalsCount = useMemo(
    () => activeChatProposals.filter((p) => p.readyToAdopt !== false).length,
    [activeChatProposals],
  );
  const pendingCollisionsCount = useMemo(
    () =>
      activeChatProposals.reduce(
        (max, p) => Math.max(max, p.pendingCollisionsCount ?? 0),
        0,
      ),
    [activeChatProposals],
  );
  const stepGuide = useMemo(
    () =>
      deriveWorkbenchStepGuide({
        stage,
        panel,
        isDemo,
        layoutMode: approval?.layoutMode ?? layoutMode,
        movesCount: review?.moves.length ?? 0,
        hasAdoptedAgentPlan: adoptedAgentPlan,
        layoutSession,
        readyProposalsCount,
        pendingCollisionsCount,
        hasCopperReady: Boolean(live?.data?.copperDigest || (isDemo && copperSegments.length > 0)),
        addedTracksCount: manifest.addedCopperCount,
        addedViasCount: manifest.addedViaCount,
        canRebind,
        combinedReceipt,
      }),
    [
      stage,
      panel,
      isDemo,
      approval?.layoutMode,
      layoutMode,
      review?.moves.length,
      adoptedAgentPlan,
      layoutSession,
      readyProposalsCount,
      pendingCollisionsCount,
      live?.data?.copperDigest,
      copperSegments.length,
      manifest.addedCopperCount,
      manifest.addedViaCount,
      canRebind,
      combinedReceipt,
    ],
  );

  function stopTrial() {
    const job = agentJob.current;
    agentJob.current = null;
    setAgent(undefined);
    if (job?.id) void layout.stopAgent(job.ticket, job.id).catch(() => {});
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const job = agentJob.current;
      agentJob.current = null;
      if (job?.id) void layout.stopAgent(job.ticket, job.id).catch(() => {});
    };
  }, []);

  function discardLiveTicket() {
    stopTrial();
    if (approval?.ticket && stage === "ready") {
      void layout.cancel(approval.ticket).catch(() => {});
    }
    setApproval(null);
    highlight("");
    focusNet("");
  }

  function enterDemoMode() {
    if (busy.current) return;
    discardLiveTicket();
    const bundle = createOfflinePcbDemoBundle();
    setDemoBundle(bundle);
    setApproval(bundle.approval);
    setChoice("best");
    setPanel("plan");
    setAdoptedAgentPlan(false);
    setStage("ready");
    setMessage("");
    setLockedRefs(["U1"]);
    newView((n) => n + 1);
  }

  async function load(preferred: string) {
    if (busy.current) return;
    busy.current = true;
    setDemoBundle(null);
    discardLiveTicket();
    setStage("reading");
    setMessage("");
    try {
      if (window.top !== window.self) throw Error("请在独立窗口中打开布局工具");
      const { sessions } = await layout.sessions();
      setWindows(sessions);
      if (!sessions.length) throw Error("未找到嘉立创窗口。请打开 PCB 后重新读取。");
      const id = preferred || (sessions.length === 1 ? sessions[0].id : "");
      if (!sessions.some((s) => s.id === id)) {
        setSession("");
        setStage("choose");
        return;
      }
      setSession(id);
      const tab = new URLSearchParams(location.hash.slice(1)).get("tab") ?? undefined;
      const result = await layout.discover(id, tab, layoutMode);
      setPanel(
        result.review.moves.length
          ? "plan"
          : result.scope?.links.length
            ? "scope"
            : "scope",
      );
      setChoice("best");
      setAdoptedAgentPlan(false);
      if (result.layoutMode) setLayoutMode(result.layoutMode);
      if (result.review.assembly?.length) {
        setLayers((prev) => ({ ...prev, occupancy: true }));
      }
      const persistedLocks = (result.persistedConstraints?.lockedRefs ?? []).map((l) => l.ref);
      setLockedRefs([...new Set([result.review.anchor.ref, ...persistedLocks])]);
      newView((n) => n + 1);
      setNow(Date.now());
      setApproval(result);
      setStage("ready");
    } catch (e) {
      setStage("error");
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    shell.current?.focus();
    const params =
      typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const wantsDemo = initialDemo || params?.get("demo") === "1";
    const preferredSession = params?.get("session")?.trim() ?? "";
    void Promise.resolve().then(() => {
      if (wantsDemo) enterDemoMode();
      else void load(preferredSession);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live 1s countdown & expiry monitor (disabled in offline demo mode)
  useEffect(() => {
    if (isDemo || !approval?.ticket || stage !== "ready") return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const expire = setTimeout(
      () => setStage("expired"),
      Math.max(0, approval.expires - Date.now()),
    );
    return () => {
      clearInterval(tick);
      clearTimeout(expire);
    };
  }, [approval, stage, isDemo]);

  useEffect(() => {
    if (stage !== "writing") return;
    const prevent = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [stage]);

  async function switchLayoutMode(nextMode: "relaxed" | "compact") {
    setLayoutMode(nextMode);
    if (isDemo || busy.current || !approval?.ticket || stage !== "ready") return;
    stopTrial();
    setHover(undefined);
    setPatch(undefined);
    busy.current = true;
    setStage("reading");
    setMessage("");
    try {
      const next = await layout.setLayoutMode(approval.ticket, nextMode);
      if (base) setPrevious({ before: base, after: next.review });
      setApproval(next);
      setChoice("best");
      setAdoptedAgentPlan(false);
      newView((n) => n + 1);
      setNow(Date.now());
      setStage("ready");
    } catch (e) {
      setStage("error");
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  function toggleLayer(key: PcbLayerKey) {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  // Non-intrusively poll pending Chat proposals for this live PCB session.
  useEffect(() => {
    if (isDemo || !session || stage !== "ready") return;
    let alive = true;
    const fetchProposals = () => {
      void fetch(`/api/eda/pcb/proposals?session=${encodeURIComponent(session)}`, {
        cache: "no-store",
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { proposals?: ChatPcbProposalItem[] } | null) => {
          if (alive && Array.isArray(data?.proposals)) {
            setChatProposals(data.proposals);
          }
        })
        .catch(() => {});
    };
    fetchProposals();
    const timer = setInterval(fetchProposals, layoutSession?.isStreaming ? 2500 : 8000);
    window.addEventListener("focus", fetchProposals);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("focus", fetchProposals);
    };
  }, [isDemo, session, stage, layoutSession?.isStreaming]);

  // Poll live status of the auto-created multi-step `pcb_layout` session while streaming.
  useEffect(() => {
    const sid = layoutSession?.sessionId;
    if (!sid || !layoutSession?.isStreaming) return;
    let alive = true;
    const poll = () => {
      void fetch(`/api/eda/pcb/layout-session?sessionId=${encodeURIComponent(sid)}`, {
        cache: "no-store",
      })
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (
            data:
              | {
                  ok?: boolean;
                  isStreaming?: boolean;
                  toolCalls?: number;
                  lastToolName?: string | null;
                  lastAssistantText?: string;
                  fullAssistantText?: string;
                  steps?: PcbLayoutSessionState["steps"];
                  liveError?: string | null;
                }
              | null,
          ) => {
            if (!alive || !data?.ok) return;
            const stillStreaming = Boolean(data.isStreaming);
            setLayoutSession((prev) =>
              prev && prev.sessionId === sid
                ? {
                    ...prev,
                    starting: false,
                    isStreaming: stillStreaming,
                    toolCalls: data.toolCalls ?? prev.toolCalls,
                    lastToolName: data.lastToolName ?? prev.lastToolName,
                    lastAssistantText: data.lastAssistantText || prev.lastAssistantText,
                    fullAssistantText: data.fullAssistantText || prev.fullAssistantText,
                    steps: Array.isArray(data.steps) ? data.steps : prev.steps,
                    error: data.liveError ?? prev.error,
                  }
                : prev,
            );
            // When the multi-step `pcb_layout` session finishes, always clear cached copper
            // so any `route_hints` written onto the live ticket (even with zero part moves /
            // `proposal_id === null`) are freshly routed by Rust 3D, and auto-reveal `实体铜线`
            // + `3. 走线` when there is no pending move proposal waiting to be adopted.
            if (!stillStreaming && !data.liveError && syncedFinishedSession.current !== sid) {
              syncedFinishedSession.current = sid;
              setPatch(undefined);
              const steps = Array.isArray(data.steps) ? data.steps : [];
              const touchedCopper =
                steps.some(
                  (s) =>
                    s.tool === "eda_pcb_voxel_plan" ||
                    s.tool === "eda_pcb_preview_copper" ||
                    s.tool === "eda_pcb_voxel_map",
                ) ||
                data.lastToolName === "eda_pcb_voxel_plan" ||
                data.lastToolName === "eda_pcb_preview_copper" ||
                data.lastToolName === "eda_pcb_voxel_map";
              if (touchedCopper && !isDemo && stage === "ready" && activeTicket) {
                const anchorUpper = review?.anchor.ref.toUpperCase() ?? "";
                if (!session) {
                  setLayers((l) => ({ ...l, proposedCopper: true, existingCopper: true }));
                  setPanel("routes");
                } else {
                  void fetch(`/api/eda/pcb/proposals?session=${encodeURIComponent(session)}`, {
                    cache: "no-store",
                  })
                    .then((r) => (r.ok ? r.json() : null))
                    .then((pData: { proposals?: ChatPcbProposalItem[] } | null) => {
                      if (!mountedRef.current) return;
                      const fresh = Array.isArray(pData?.proposals) ? pData.proposals : [];
                      if (Array.isArray(pData?.proposals)) {
                        setChatProposals(pData.proposals);
                      }
                      const hasPendingReadyMove = fresh.some(
                        (p) =>
                          p.kind === "trial_edit" &&
                          Boolean(p.edit) &&
                          p.readyToAdopt !== false &&
                          (!anchorUpper || p.anchorRef.toUpperCase() === anchorUpper),
                      );
                      if (!hasPendingReadyMove) {
                        setLayers((l) => ({ ...l, proposedCopper: true, existingCopper: true }));
                        setPanel("routes");
                      }
                    })
                    .catch(() => {
                      if (!mountedRef.current) return;
                      setLayers((l) => ({ ...l, proposedCopper: true, existingCopper: true }));
                      setPanel("routes");
                    });
                }
              }
            }
          },
        )
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSession?.sessionId, layoutSession?.isStreaming]);

  async function startMultiStepSession() {
    if (isDemo || !approval?.ticket || !review || busy.current) return;
    setMessage("");
    setLayoutSession({
      sessionId: "",
      sessionName: `[PCB局部] ${review.anchor.ref} 多步布局与补线`,
      sessionUrl: "",
      model: "pcb_layout",
      starting: true,
      isStreaming: true,
      toolCalls: 0,
    });
    try {
      const res = await fetch("/api/eda/pcb/layout-session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ticket: approval.ticket,
          session,
          anchorRef: review.anchor.ref,
          lockedRefs: agentLocks,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        sessionId?: string;
        sessionName?: string;
        sessionUrl?: string;
        model?: string;
      };
      if (!res.ok || !data.ok || !data.sessionId) {
        setLayoutSession(null);
        setMessage(data.error || "启动多步 PCB 布局会话失败");
        return;
      }
      setLayoutSession({
        sessionId: data.sessionId,
        sessionName: data.sessionName || `[PCB局部] ${review.anchor.ref} 多步布局与补线`,
        sessionUrl: data.sessionUrl || `/?session=${encodeURIComponent(data.sessionId)}`,
        model: data.model || "pcb_layout",
        starting: false,
        isStreaming: true,
        toolCalls: 0,
      });
    } catch (e) {
      setLayoutSession(null);
      setMessage(e instanceof Error ? e.message : "启动多步 PCB 布局会话失败");
    }
  }

  async function stopMultiStepSession() {
    const sid = layoutSession?.sessionId;
    if (!sid) {
      setLayoutSession(null);
      return;
    }
    try {
      await fetch("/api/eda/pcb/layout-session", {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: sid }),
      });
    } finally {
      setLayoutSession((prev) => (prev && prev.sessionId === sid ? { ...prev, isStreaming: false, starting: false } : prev));
    }
  }

  function syncConstraints(payload: Record<string, unknown>) {
    if (isDemo) return;
    void fetch("/api/eda/pcb/constraints", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  function dismissChatProposal(id: string, applied = false) {
    setChatProposals((prev) => prev.filter((p) => p.id !== id));
    void fetch("/api/eda/pcb/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, ...(applied ? { applied: true } : {}) }),
    }).catch(() => {});
  }

  async function previewChatProposal(proposal: ChatPcbProposalItem) {
    if (isDemo || busy.current || !approval?.ticket || !proposal.edit || !review) return;
    try {
      const next = await layout.adjust(
        approval.ticket,
        proposal.edit,
        false,
        choice === "before" ? "before" : undefined,
      );
      setHover({ source: review, candidate: next.review });
      setMessage(`正在对比对话建议：${agentEditLabel(proposal.edit)}（未修改当前预览，点采纳后生效）`);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "对话建议与当前选区不兼容，已保留原案");
    }
  }

  async function applyChatProposal(proposal: ChatPcbProposalItem, openCopperAfter = false) {
    const chain = proposal.edits?.length ? proposal.edits : proposal.edit ? [proposal.edit] : [];
    if (
      !chain.length ||
      proposal.readyToAdopt === false ||
      isDemo ||
      busy.current ||
      !approval?.ticket ||
      stage !== "ready" ||
      choice === "translation"
    ) {
      return;
    }
    setHover(undefined);
    stopTrial();
    busy.current = true;
    setStage("reading");
    setMessage("");
    const currentTicket = approval.ticket;
    let latestApproval: Approval = approval;
    const prevBase = base;
    try {
      // Adopt the daemon-verified final collision-free pose atomically in one step
      // (supports non-Klotski multi-step rearrangements whose intermediate steps overlapped).
      latestApproval = await layout.adoptProposal(currentTicket, proposal.id);
      setApproval(latestApproval);
      setAdoptedAgentPlan(true);
      const nextChoice: Choice = latestApproval.restoredBefore ? "before" : "best";
      setChoice(nextChoice);
      if (prevBase) {
        setPrevious({ before: prevBase, after: chooseReview(latestApproval, nextChoice) });
      }
      highlight("");
      dismissChatProposal(proposal.id, true);
      if (openCopperAfter) {
        setPatch(undefined);
        setPanel("routes");
        setLayers((prev) => ({ ...prev, proposedCopper: true, existingCopper: true }));
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "采纳多步建议失败，请重新读取");
    } finally {
      busy.current = false;
      setStage(Date.now() >= latestApproval.expires ? "expired" : "ready");
    }
  }

  function toggleLock(ref: string) {
    if (busy.current || approval?.historyLocks?.includes(ref)) return;
    // A late reply was evaluated under a different set of human constraints.
    stopTrial();
    const removing = lockedRefs.includes(ref);
    setLockedRefs((prev) =>
      removing ? prev.filter((r) => r !== ref) : [...prev, ref],
    );
    if (removing) {
      syncConstraints({ action: "remove", locked_refs: [ref] });
    } else {
      syncConstraints({
        action: "upsert",
        locked_refs: [{ ref, source: "human", reason: "工作台人工锁定" }],
      });
    }
  }

  async function recompute(request: {ref: string; group?: true} | {ref: string; edges: number[]} | {restore: true}) {
    if (isDemo || busy.current || !approval?.ticket || stage !== "ready") return;
    stopTrial();
    busy.current = true;
    setStage("reading");
    try {
      const next = "restore" in request
        ? await layout.restoreClearance(approval.ticket)
        : "edges" in request
          ? await layout.clearance(approval.ticket, request.ref, request.edges)
          : await layout.toggle(approval.ticket, request.ref, request.group, choice === "before" ? "before" : undefined);
      if ("edges" in request) {
        setLayers(prev => ({ ...prev, occupancy: true }));
        const stored = next.review.assembly?.find((a) => a.ref === request.ref);
        // Clearing an assembly clearance removes any stale persisted entry on disk;
        // casual non-zero trials stay session-scoped so they never silently poison future reads.
        if (!stored || !stored.edges.some((v) => v > 0)) {
          syncConstraints({
            action: "remove",
            assembly_clearances: [request.ref],
          });
        }
      }
      if (base) setPrevious({ before: base, after: next.review });
      newView((n) => n + 1);
      setMessage("");
      setChoice("best");
      setApproval(next);
      setStage("ready");
    } catch (e) {
      setStage("error");
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  async function adjust(edit: PlacementEdit) {
    if (isDemo) {
      if (demoBundle?.agentReport.proposed && edit.kind === "move" && edit.ref === "C88") {
        setApproval((prev) =>
          prev
            ? {
                ...prev,
                review: demoBundle.agentReport.proposed!.review,
                editDepth: (prev.editDepth ?? 0) + 1,
              }
            : prev,
        );
        setAgent(undefined);
        setMessage("已将演示建议应用到当前只读预览（不会写入真实板卡）。");
      }
      return;
    }
    if (busy.current || !approval?.ticket || stage !== "ready" || choice === "translation") return;
    stopTrial();
    busy.current = true;
    setStage("reading");
    setMessage("");
    try {
      const next = await layout.adjust(
        approval.ticket,
        edit,
        true,
        choice === "before" ? "before" : undefined,
      );
      setApproval(next);
      setChoice(next.restoredBefore ? "before" : "best");
      if (base) setPrevious({ before: base, after: chooseReview(next, next.restoredBefore ? "before" : "best") });
      highlight("");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "未能调整，请重新读取");
    } finally {
      busy.current = false;
      setStage(Date.now() >= approval.expires ? "expired" : "ready");
    }
  }

  async function advise() {
    if (!base || busy.current || agentJob.current || stage !== "ready" || choice === "translation") {
      return;
    }
    if (isDemo && demoBundle) {
      setAgent({ source: base, report: demoBundle.agentReport, show: true });
      setHover(undefined);
      return;
    }
    if (!approval?.ticket) return;
    const job: TrialJob = { autoShow: true, ticket: approval.ticket };
    agentJob.current = job;
    setAgent({ source: base });
    setMessage("");
    setHover(undefined);
    try {
      const start = await layout.startAgent(
        approval.ticket,
        choice === "before" ? "before" : undefined,
        agentLocks,
      );
      job.id = start.job;
      setApproval(current => current?.ticket === job.ticket ? { ...current, expires: start.expires } : current);
      if (agentJob.current !== job) {
        void layout.stopAgent(job.ticket, start.job).catch(() => {});
        return;
      }
      while (agentJob.current === job) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (agentJob.current !== job) return;
        const state = await layout.agentStatus(job.ticket, start.job);
        if (agentJob.current !== job) return;
        if (state.state === "running") continue;
        if (state.state === "failed") throw Error(state.error);
        setAgent({ source: base, report: state.report, show: job.autoShow && Boolean(state.report.proposed) });
        break;
      }
    } catch (e) {
      if (agentJob.current === job) {
        if (job.id) void layout.stopAgent(job.ticket, job.id).catch(() => {});
        setAgent({
          source: base,
          error: e instanceof Error ? e.message : "试排失败，保留原案",
        });
      }
    } finally {
      if (agentJob.current === job) agentJob.current = null;
    }
  }

  async function confirm() {
    if (
      isDemo ||
      trial ||
      busy.current ||
      stage !== "ready" ||
      !approval?.ticket ||
      !review?.moves.length
    ) {
      return;
    }
    if (Date.now() >= approval.expires) {
      setStage("expired");
      return;
    }
    busy.current = true;
    setStage("writing");
    try {
      const { count } = await layout.confirm(
        approval.ticket,
        approval.translation ? choice : undefined,
      );
      if (count !== review.moves.length) {
        throw Error("回执数量不符，请检查画布，不要重试。");
      }
      setCombinedReceipt(null);
      setStage("done");
    } catch (e) {
      setStage("error");
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  async function rebindToLiveCanvas() {
    if (isDemo || busy.current || !approval?.ticket || !review?.moves.length) return;
    busy.current = true;
    setStage("reading");
    setMessage("");
    setPatch(undefined);
    try {
      const next = await layout.rebindProposal(
        approval.ticket,
        approval.translation ? choice : undefined,
      );
      setApproval(next);
      setChoice("best");
      if (next.review.assembly?.length) {
        setLayers((prev) => ({ ...prev, occupancy: true }));
      }
      setNow(Date.now());
      setStage("ready");
      setMessage("已按当前嘉立创画布重新核验无碰撞，可以直接点「确认写入」。");
    } catch (e) {
      setStage("error");
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  async function clearActiveClearances() {
    if (isDemo || busy.current || !approval?.ticket) return;
    const refs = (review?.assembly ?? []).map((a) => a.ref);
    if (!refs.length) return;
    syncConstraints({ action: "remove", assembly_clearances: refs });
    await load(session);
  }

  async function confirmCombined() {
    const copperDigest = live?.data?.copperDigest;
    if (
      isDemo ||
      trial ||
      busy.current ||
      stage !== "ready" ||
      !approval?.ticket ||
      !review?.moves.length ||
      !copperDigest
    ) {
      return;
    }
    if (Date.now() >= approval.expires) {
      setStage("expired");
      return;
    }
    busy.current = true;
    setStage("writing");
    try {
      const res = await layout.confirmCombined(
        approval.ticket,
        choice,
        copperDigest,
      );
      if (res.count !== review.moves.length) {
        throw Error("组合回执摆件数量不符，请检查画布，不要重试。");
      }
      setCombinedReceipt({
        count: res.count,
        addedTracks: res.addedTracks,
        addedVias: res.addedVias,
      });
      setStage("done");
    } catch (e) {
      setStage("error");
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      busy.current = false;
    }
  }

  function close() {
    if (busy.current) return;
    discardLiveTicket();
    setStage("cancelled");
    window.close();
  }

  const info = {
    reading: review ? "正在重算预览…" : "正在读取选区与板框…",
    choose: "请选择嘉立创窗口",
    writing: "请勿切页或编辑，正在写入并回读…",
    error: message,
    expired: "预览已过期，请重新读取。",
    cancelled: "预览已关闭。",
    done: combinedReceipt
      ? `已原子写入 ${combinedReceipt.count} 件摆件 + ${combinedReceipt.addedTracks} 段铜线${combinedReceipt.addedVias ? ` + ${combinedReceipt.addedVias} 个过孔` : ""}并回读核验。未保存，可在 PCB 中按一次 Ctrl+Z 整组撤销。`
      : `已${turns ? "摆放" : "平移"} ${review?.moves.length} 件并回读核验。未保存，可在 PCB 中按一次 Ctrl+Z 撤销。`,
    ready:
      message ||
      (isDemo
        ? demoBundle?.extras.demoLabel ?? "离线演示模式 · 仅预览交互，不写入真实板卡"
        : panel === "scope"
          ? `点选要靠近 ${review?.anchor.ref} 的器件，仅重算预览。已选 ${included}/24 件。`
          : !review?.moves.length
            ? "该方案没有可安全摆放的器件。"
            : turns
              ? `含 ${turns} 件旋转，不翻面。确认后请勿切页或编辑。`
              : "仅平移，不翻面、不旋转。确认后请勿切页或编辑。"),
  }[stage];

  const statusText = routing && stage === "ready" && !isDemo
    ? copperMessage ?? "补线预览 · 仅检查当前局部方案，不写铜、不替代官方 DRC"
    : trial
    ? "正在对比 Agent 建议。采纳到预览后可继续微调、撤销或确认。"
    : review
      ? info
      : "仅读取当前窗口，不会自动切页";

  return (
    <div
      ref={shell}
      tabIndex={-1}
      className="pcb-workbench relative z-10 flex h-dvh min-h-[420px] flex-col overflow-hidden text-fg focus:outline-none"
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.isTrusted) close();
      }}
    >
      <PcbHeader
        pcbId={approval?.pcb}
        layoutMode={approval?.layoutMode ?? layoutMode}
        onSelectLayoutMode={(mode) => void switchLayoutMode(mode)}
        activeClearanceRefs={(review?.assembly ?? []).map((a) => a.ref)}
        onClearClearances={() => void clearActiveClearances()}
        countdown={countdown}
        windows={windows}
        session={session}
        loading={loading}
        isDemo={isDemo}
        onSelectWindow={(id) => void load(id)}
        onReload={() => void load(session)}
        onToggleDemo={() => {
          if (isDemo) void load(session);
          else enterDemoMode();
        }}
      />

      {review && approval && (
        <PcbStepGuideStrip
          guide={stepGuide}
          onSelectTab={(tab) => {
            setPanel(tab);
            if (tab === "routes") {
              setLayers((prev) => ({ ...prev, proposedCopper: true, existingCopper: true }));
            }
          }}
        />
      )}

      {activeChatProposals.some((p) => p.readyToAdopt !== false) && stage === "ready" && (() => {
        const readyList = activeChatProposals.filter((p) => p.readyToAdopt !== false);
        const top = readyList[0];
        return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-accent/30 bg-accent/10 px-4 py-2 text-[12px]">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-accent/35 bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-medium text-accent">
              <Sparkles size={11} />
              来自对话的新建议{readyList.length > 1 ? ` (${readyList.length})` : ""}
            </span>
            <span className="truncate font-medium text-fg">
              {top.summary}
            </span>
            {top.metricsDiff?.badges.slice(0, 3).map((b, i) => (
              <span
                key={i}
                className="rounded border border-line bg-panel/90 px-1.5 py-0.5 font-mono text-[10.5px] text-fg-secondary"
              >
                {b}
              </span>
            ))}
            {top.warning && (
              <span className="inline-flex items-center gap-1 text-[11px] text-warning">
                <AlertTriangle size={12} />
                {top.warning}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {(top.stepCount ?? 1) <= 1 && (
              <button
                type="button"
                onClick={() => void previewChatProposal(top)}
                className="rounded-lg border border-line-strong bg-panel px-2.5 py-1 text-[11px] font-medium text-fg transition hover:bg-raised"
              >
                对比试看
              </button>
            )}
            <button
              type="button"
              onClick={() => void applyChatProposal(top, true)}
              className="rounded-lg bg-success px-2.5 py-1 text-[11px] font-medium text-primary-fg transition hover:brightness-110"
            >
              采纳{(top.stepCount ?? 1) > 1 ? ` ${top.stepCount} 步` : ""}并补引线
            </button>
            <button
              type="button"
              onClick={() => void applyChatProposal(top, false)}
              className="rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-fg transition hover:bg-accent-hover"
            >
              仅采纳摆件
            </button>
            <button
              type="button"
              onClick={() => {
                setHover(undefined);
                dismissChatProposal(top.id);
              }}
              aria-label="忽略此对话建议"
              className="rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg"
            >
              <X size={13} />
            </button>
          </div>
        </div>
        );
      })()}

      {review && approval ? (
        <main className="flex min-h-0 flex-1 flex-col md:flex-row">
          <PcbCanvas
            key={`${viewId}-${choice === "translation" ? "translation" : "pose"}-${isDemo ? "demo" : "live"}`}
            review={review}
            baselineReview={routing && previous?.after === review ? previous.before : trial ? base : proposal?.review}
            active={active}
            highlight={highlight}
            net={net}
            layers={layers}
            onToggleLayer={toggleLayer}
            copperSegments={copperSegments}
            copperVias={copperVias}
            lockedRefs={agentLocks}
            historyLocks={approval.historyLocks}
            onToggleLock={!isDemo && !trial && stage === "ready" && panel === "plan" && choice !== "translation" ? toggleLock : undefined}
            isTrialView={Boolean(trial)}
            editor={
              !isDemo &&
              !trial &&
              approval.ticket &&
              approval.editDepth !== undefined &&
              choice !== "translation" &&
              stage === "ready" &&
              panel === "plan"
                ? {
                    ticket: approval.ticket,
                    depth: approval.editDepth,
                    prior: choice === "before" ? "before" : undefined,
                    stage: (edit) => void adjust(edit),
                    beginDrag: () => {
                      if (agentJob.current) agentJob.current.autoShow = false;
                    },
                    show: (candidate) =>
                      setHover(candidate ? { source: review, candidate } : undefined),
                  }
                : undefined
            }
          />
          <PcbInspector
            approval={approval}
            review={review}
            details={details ?? review}
            scope={scope}
            links={links}
            included={included}
            choice={choice}
            panel={panel}
            active={active}
            stage={stage}
            isDemo={isDemo}
            isTrialView={Boolean(trial)}
            agentRunning={Boolean(advice && !report && !advice.error)}
            agentReport={report}
            selectedProposal={selected}
            onSelectProposal={(index) => {
              if (!advice || !trialChoices(report)[index]) return;
              setHover(undefined);
              setAgent({ ...advice, selected: index, show: true });
            }}
            agentError={advice?.error}
            evidence={evidence}
            constraints={constraints}
            copperSegments={copperSegments}
            copper={live?.data}
            copperMessage={copperMessage}
            copperLoading={copperLoading}
            onRefreshCopper={!isDemo && activeTicket ? () => {
              setPatch(undefined);
              setLayers((prev) => ({ ...prev, proposedCopper: true, existingCopper: true }));
            } : undefined}
            onSelectChoice={(next) => {
              if (next !== choice) setPatch(undefined);
              setChoice(next);
              highlight("");
              stopTrial();
            }}
            onToggleRelief={() => {
              stopTrial();
              setChoice((prev) => (prev === "before" ? "best" : "before"));
            }}
            onSelectPanel={(tab) => {
              setPanel(tab);
              if (tab === "routes") {
                setLayers((prev) => ({ ...prev, proposedCopper: true, existingCopper: true }));
              }
            }}
            onHighlight={highlight}
            onFocusNet={focusNet}
            onToggleOwnership={(ref, group) => void recompute({ ref, group })}
            onClearance={(ref, edges) => void recompute({ ref, edges })}
            onRestoreClearance={() => void recompute({ restore: true })}
            onRunAgent={() => void advise()}
            onToggleAgentView={() => {
              if (!advice) return;
              setAgent({ ...advice, show: !trial });
            }}
            onAcceptAgent={(edit) => void adjust(edit)}
            onDismissAgent={stopTrial}
            layoutSession={layoutSession}
            sessionProposals={activeChatProposals}
            onStartLayoutSession={() => void startMultiStepSession()}
            onStopLayoutSession={() => void stopMultiStepSession()}
            onApplyChatProposal={(p, openCopper) => void applyChatProposal(p, openCopper)}
            onDismissChatProposal={(id) => {
              setHover(undefined);
              dismissChatProposal(id);
            }}
          />
        </main>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="glass-card greet-rise max-w-md rounded-3xl border px-7 py-8 text-center">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-accent/30 bg-accent/10 text-accent">
              {loading ? <LoaderCircle size={22} className="animate-spin" /> : <Cpu size={22} />}
            </div>
            <h2 className="text-[15.5px] font-semibold text-fg">{info}</h2>
            {!loading && (
              <>
                <p className="mt-2 text-[12.5px] leading-relaxed text-fg-muted">
                  在嘉立创专业版 PCB 中单选一颗已放入板框的主件，或连同板外 R/C 一起框选后点「重新读取」。
                </p>
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => void load(session)}
                    className="btn-press inline-flex items-center gap-1.5 rounded-xl bg-primary px-4 py-2 text-[12.5px] font-medium text-primary-fg hover:bg-primary-hover"
                  >
                    <RefreshCw size={13} />
                    重新读取画布
                  </button>
                  <button
                    type="button"
                    onClick={enterDemoMode}
                    className="btn-press inline-flex items-center gap-1.5 rounded-xl border border-accent/35 bg-accent/10 px-4 py-2 text-[12.5px] font-medium text-accent transition hover:bg-accent/20"
                  >
                    <FlaskConical size={13} />
                    加载离线演示板（CODER 场景）
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <PcbTransactionFooter
        stage={stage}
        statusText={statusText}
        planSourceLabel={planSourceLabel}
        loading={loading}
        copperLoading={copperLoading}
        isDemo={isDemo}
        isTrialView={Boolean(trial)}
        movesCount={review?.moves.length ?? 0}
        turnsCount={turns}
        manifest={manifest}
        canRebind={canRebind}
        onRebind={() => void rebindToLiveCanvas()}
        onClose={close}
        onConfirm={() => void confirm()}
        onConfirmCombined={() => void confirmCombined()}
      />
    </div>
  );
}
