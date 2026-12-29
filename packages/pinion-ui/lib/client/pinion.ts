/**
 * PinionClient — the browser SDK, 1:1 with the calls the web UI makes.
 *
 * Methods throw `ClientError` on failure; the low-level `api()` helper stays
 * available for callers that prefer `{ ok, error }`.
 */

import type {
  AuditDomainFilter,
  AuditTimeRange,
  ProjectAuditResponse,
} from "@/lib/audit/types";
import type { AgentReport, Approval, Choice, PlacementEdit, Session as PcbSession } from "@/lib/eda/pcb-layout";
import type { PcbCopperPreview } from "@/lib/eda/pcb-workbench";
import { request, requestRaw, type ApiResult, type HttpClientOptions } from "./http";
import { subscribeSession } from "./stream";
import type { AskUserAfkSettings } from "@/lib/ask-user-afk";
import { rawFileUrl, type BrowseEntry, type FilePreviewData } from "@/lib/file-browser";
import type { GitStatusSnapshot } from "@/lib/git-status";
import type {
  Eprj3FilePayload,
  Eprj3GitDiff,
  Eprj3GitHistory,
  Eprj3Tree,
} from "@/lib/eda/eprj3";
import type {
  WorktreeEntry,
  WorktreeList,
  WorktreeMergeResult,
  WorktreeScore,
} from "@/lib/eda/worktree";
import type {
  MergeApplyResult,
  MergeChoice,
  MergeComparison,
  MergeFileDiff,
  MergeSide,
} from "@/lib/eda/merge";
import type { MentionEntry } from "@/lib/file-mentions";
import type {
  AgentMessage,
  CallContext,
  CreateSessionInput,
  RpcResponse,
  DialogAnswer,
  FolderListing,
  HealthSnapshot,
  ModelListing,
  PiModel,
  ProcessLimits,
  ProjectInfo,
  PromptInput,
  RunningProcessInfo,
  SessionDetail,
  SessionEvent,
  SessionListItem,
  SessionMessagesSnapshot,
  SessionRecord,
  SessionStatsSnapshot,
  Unsubscribe,
} from "@/lib/control/types";

export interface PinionClientOptions extends HttpClientOptions {
  EventSource?: typeof EventSource;
}

export class ClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ClientError";
  }
}

const enc = encodeURIComponent;

export class PinionClient {
  readonly opts: PinionClientOptions;

  constructor(opts: PinionClientOptions = {}) {
    this.opts = opts;
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const r: ApiResult<T> = await request<T>(path, init, this.opts);
    if (!r.ok || r.data === undefined) {
      throw new ClientError(r.error ?? "Request failed");
    }
    return r.data;
  }

  private post(path: string, body: unknown): Promise<unknown> {
    return this.call(path, { method: "POST", body: JSON.stringify(body ?? {}) });
  }

  /**
   * Daemon-proxy call: `/api/eda/*` relays the daemon body verbatim (no
   * `data` envelope), so this returns the body itself.
   */
  private async rawCall<T>(path: string, init?: RequestInit): Promise<T> {
    const r: ApiResult<T> = await requestRaw<T>(path, init, this.opts);
    if (!r.ok || r.data === undefined) {
      throw new ClientError(r.error ?? "Request failed");
    }
    return r.data;
  }

  private async pcbAction<T>(body: object): Promise<T> {
    try {
      const result = await this.rawCall<T & { ok: boolean }>("/api/eda/pcb/layout", {
        method: "POST", body: JSON.stringify(body), redirect: "error", cache: "no-store",
      });
      if (result.ok !== true) throw new Error();
      return result;
    } catch (error) {
      if (error instanceof ClientError) throw error;
      throw new ClientError("未收到有效回执。如已确认，请先核对画布，不要重试。");
    }
  }

  health = {
    get: (): Promise<HealthSnapshot> => this.call<HealthSnapshot>("/api/health"),
  };

  settings = {
    projectAudit: (params?: {
      project?: string;
      range?: AuditTimeRange;
      domain?: AuditDomainFilter;
      refresh?: boolean;
    }): Promise<ProjectAuditResponse> => {
      const q = new URLSearchParams();
      if (params?.project) q.set("project", params.project);
      if (params?.range && params.range !== "all") q.set("range", params.range);
      if (params?.domain && params.domain !== "all") q.set("domain", params.domain);
      if (params?.refresh) q.set("refresh", "1");
      const qs = q.toString();
      return this.call<ProjectAuditResponse>(
        qs ? `/api/settings/project-audit?${qs}` : "/api/settings/project-audit",
        { cache: "no-store" },
      );
    },

    getAfk: (): Promise<AskUserAfkSettings> =>
      this.call<AskUserAfkSettings>("/api/settings/afk"),

    setAfk: (patch: Partial<AskUserAfkSettings>): Promise<AskUserAfkSettings> =>
      this.call<AskUserAfkSettings>("/api/settings/afk", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
  };

  sessions = {
    list: async (): Promise<SessionListItem[]> =>
      (await this.call<{ sessions: SessionListItem[] }>("/api/sessions")).sessions,

    create: async (input: CreateSessionInput): Promise<SessionRecord> =>
      (
        await this.call<{ session: SessionRecord }>("/api/sessions", {
          method: "POST",
          body: JSON.stringify(input ?? {}),
        })
      ).session,

    get: (id: string, opts?: { deferImages?: boolean }): Promise<SessionDetail> =>
      this.call<SessionDetail>(
        `/api/sessions/${enc(id)}${opts?.deferImages ? "?deferImages=1" : ""}`,
      ),

    rename: async (id: string, name: string): Promise<SessionRecord> =>
      (
        await this.call<{ session: SessionRecord }>(`/api/sessions/${enc(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ name }),
        })
      ).session,

    delete: async (id: string): Promise<void> => {
      await this.call(`/api/sessions/${enc(id)}`, { method: "DELETE" });
    },

    start: (id: string): Promise<{ started: boolean; live: boolean }> =>
      this.call<{ started: boolean; live: boolean }>(`/api/sessions/${enc(id)}/start`, {
        method: "POST",
      }),

    messages: (id: string, opts?: { deferImages?: boolean }): Promise<SessionMessagesSnapshot> =>
      this.call<SessionMessagesSnapshot>(
        `/api/sessions/${enc(id)}/messages${opts?.deferImages ? "?deferImages=1" : ""}`,
      ),

    stats: (id: string): Promise<SessionStatsSnapshot> =>
      this.call<SessionStatsSnapshot>(`/api/sessions/${enc(id)}/stats`),

    prompt: (id: string, input: PromptInput): Promise<{ response: RpcResponse }> =>
      this.call<{ response: RpcResponse }>(`/api/sessions/${enc(id)}/prompt`, {
        method: "POST",
        body: JSON.stringify(input ?? {}),
      }),

    abort: (id: string): Promise<{ response: RpcResponse }> =>
      this.call<{ response: RpcResponse }>(`/api/sessions/${enc(id)}/control`, {
        method: "POST",
        body: JSON.stringify({ action: "abort" }),
      }),

    compact: (
      id: string,
      opts: { customInstructions?: string } = {},
    ): Promise<{ response: RpcResponse }> =>
      this.call<{ response: RpcResponse }>(`/api/sessions/${enc(id)}/control`, {
        method: "POST",
        body: JSON.stringify({ action: "compact", ...opts }),
      }),

    clearQueue: (id: string): Promise<unknown> =>
      this.post(`/api/sessions/${enc(id)}/control`, { action: "clear_queue" }),

    exportHtml: (id: string): Promise<unknown> =>
      this.post(`/api/sessions/${enc(id)}/control`, { action: "export_html" }),

    control: (
      id: string,
      body: { action: string } & Record<string, unknown>,
    ): Promise<{ response: RpcResponse | null; live?: boolean }> =>
      this.call<{ response: RpcResponse | null; live?: boolean }>(
        `/api/sessions/${enc(id)}/control`,
        { method: "POST", body: JSON.stringify(body) },
      ),

    bash: (id: string, command: string): Promise<{ result: unknown }> =>
      this.call<{ result: unknown }>(`/api/sessions/${enc(id)}/bash`, {
        method: "POST",
        body: JSON.stringify({ command }),
      }),

    abortBash: (id: string): Promise<{ response: RpcResponse }> =>
      this.call<{ response: RpcResponse }>(`/api/sessions/${enc(id)}/bash`, {
        method: "DELETE",
      }),

    getModel: (id: string): Promise<ModelListing> =>
      this.call<ModelListing>(`/api/sessions/${enc(id)}/model`),

    setModel: (
      id: string,
      input: { provider?: string; modelId: string; level?: string },
    ): Promise<unknown> =>
      this.post(`/api/sessions/${enc(id)}/model`, input),

    setThinkingLevel: (id: string, level: string): Promise<unknown> =>
      this.post(`/api/sessions/${enc(id)}/model`, { level }),

    lifecycle: (
      id: string,
      body: { op: string } & Record<string, unknown>,
    ): Promise<{
      response: RpcResponse;
      clonedSession?: SessionRecord;
      rewound?: { keptCount: number; removedCount: number; adjustedCut: boolean };
    }> =>
      this.call<{
        response: RpcResponse;
        clonedSession?: SessionRecord;
        rewound?: { keptCount: number; removedCount: number; adjustedCut: boolean };
      }>(`/api/sessions/${enc(id)}/lifecycle`, {
        method: "POST",
        body: JSON.stringify(body),
      }),

    answerDialog: async (id: string, body: DialogAnswer): Promise<void> => {
      await this.post(`/api/sessions/${enc(id)}/extension-ui`, body);
    },

    pauseDialogAfk: (id: string, dialogId: string): Promise<{ paused: boolean }> =>
      this.call<{ paused: boolean }>(`/api/sessions/${enc(id)}/extension-ui`, {
        method: "POST",
        body: JSON.stringify({ id: dialogId, action: "pause_afk" }),
      }),

    getTree: (id: string): Promise<{ tree: unknown }> =>
      this.call<{ tree: unknown }>(`/api/sessions/${enc(id)}/tree`),

    /** In-process projected events over HTTP EventSource. */
    subscribe: (
      id: string,
      listener: (ev: SessionEvent) => void,
      opts: { onClose?: () => void } = {},
    ): Unsubscribe =>
      subscribeSession(id, listener, {
        baseUrl: this.opts.baseUrl,
        EventSource: this.opts.EventSource,
        token: this.opts.token,
        onClose: opts.onClose,
      }),
  };

  files = {
    mentions: (
      sessionId: string,
      dir: string,
    ): Promise<{ cwd: string; dir: string; entries: MentionEntry[] }> =>
      this.call(`/api/sessions/${enc(sessionId)}/files?dir=${enc(dir)}`),

    browse: (
      sessionId: string,
      dir: string,
    ): Promise<{ cwd: string; dir: string; entries: BrowseEntry[]; truncated: boolean }> =>
      this.call(`/api/sessions/${enc(sessionId)}/files/browse?dir=${enc(dir)}`),

    preview: (sessionId: string, path: string): Promise<FilePreviewData> =>
      this.call(`/api/sessions/${enc(sessionId)}/files/content?path=${enc(path)}`),

    /** Same helper as today — still an /api URL for `<img src>`. */
    rawUrl: (
      sessionId: string,
      path: string,
      opts: { download?: boolean } = {},
    ): string => rawFileUrl(sessionId, path, opts),
  };

  processes = {
    list: (): Promise<{ processes: RunningProcessInfo[]; limits: ProcessLimits }> =>
      this.call("/api/processes"),
    stop: (id: string | null, opts: { force?: boolean } = {}): Promise<{ stopped: boolean }> =>
      this.call<{ stopped: boolean }>("/api/processes/stop", {
        method: "POST",
        body: JSON.stringify({ id, ...opts }),
      }),
  };

  git = {
    /** Working-tree changes vs HEAD: files + line counts, never diff text. */
    status: (sessionId: string): Promise<GitStatusSnapshot> =>
      this.call<GitStatusSnapshot>(`/api/sessions/${enc(sessionId)}/git`),
  };

  projects = {
    list: async (): Promise<ProjectInfo[]> =>
      (await this.call<{ projects: ProjectInfo[] }>("/api/projects")).projects,
    pin: (path: string): Promise<ProjectInfo | null> =>
      this.call<{ project: ProjectInfo | null }>("/api/projects", {
        method: "POST",
        body: JSON.stringify({ path }),
      }).then((d) => d.project),
    unpin: async (path: string): Promise<ProjectInfo[]> =>
      (
        await this.call<{ projects: ProjectInfo[] }>("/api/projects", {
          method: "DELETE",
          body: JSON.stringify({ path }),
        })
      ).projects,
    listFolders: (path: string): Promise<FolderListing> =>
      this.call(`/api/projects/folders?path=${enc(path)}`),
  };

  /**
   * EasyEDA (`.eprj3`) surfaces — M2-A.
   *
   * These ride the thin `/api/eda/*` daemon proxies, which relay the daemon's
   * body verbatim, so they use `rawCall` instead of `call`.
   */
  eda = {
    pcbLayout: {
      sessions: () => this.pcbAction<{ sessions: PcbSession[] }>({ action: "sessions" }),
      preview: (session: string, tab?: string, compare?: true) => this.pcbAction<Approval>({ action: "preview", session, tab, compare }),
      discover: (session: string, tab?: string, layoutMode?: "relaxed" | "compact") =>
        this.pcbAction<Approval>({
          action: "preview",
          session,
          tab,
          compare: true,
          discover: true,
          ...(layoutMode ? { layoutMode } : {}),
        }),
      setLayoutMode: (ticket: string, layoutMode: "relaxed" | "compact") =>
        this.pcbAction<Approval>({ action: "setLayoutMode", ticket, layoutMode }),
      toggle: (ticket: string, ref: string, group?: true, prior?: "before") => this.pcbAction<Approval>({ action: "toggle", ticket, ref, group, prior }),
      clearance: (ticket:string, ref:string, edges:number[]) =>
        this.pcbAction<Approval>({action:"clearance",ticket,ref,edges}),
      restoreClearance: (ticket:string) => this.pcbAction<Approval>({action:"restoreClearance",ticket}),
      copper: (ticket:string, choice:Choice) => this.pcbAction<PcbCopperPreview>({action:"copper",ticket,choice}),
      adjust: (ticket:string, edit:PlacementEdit, stage=false, prior?:"before") =>
        this.pcbAction<Approval>({action:"adjust",ticket,edit,stage,prior}),
      adoptProposal: (ticket: string, proposalId: string) =>
        this.pcbAction<Approval>({ action: "adoptProposal", ticket, proposalId }),
      rebindProposal: (ticket: string, choice?: Choice) =>
        this.pcbAction<Approval>({ action: "rebindProposal", ticket, choice }),
      agent: (ticket:string,prior?:"before",locked?:string[]) =>
        this.pcbAction<AgentReport>({action:"agent",ticket,prior,locked}),
      startAgent: (ticket:string,prior?:"before",locked?:string[]) =>
        this.pcbAction<{job:string;expires:number}>({action:"agent",ticket,prior,locked,background:true}),
      agentStatus: (ticket:string,job:string) =>
        this.pcbAction<{state:"running"}|{state:"done";report:AgentReport}|{state:"failed";error:string}>({action:"agentStatus",ticket,job}),
      stopAgent: (ticket:string,job:string) => this.pcbAction<{stopped:true}>({action:"agentStop",ticket,job}),
      confirm: (ticket: string, choice?: Choice) => this.pcbAction<{ count: number }>({ action: "confirm", ticket, choice }),
      confirmCombined: (ticket: string, choice: Choice, copperDigest: string) =>
        this.pcbAction<{ count: number; addedTracks: number; addedVias?: number; proposedSegments: number }>({
          action: "confirmCombined",
          ticket,
          choice,
          copperDigest,
        }),
      cancel: (ticket: string) => this.pcbAction<{ cancelled: boolean }>({ action: "cancel", ticket }),
    },
    eprj3: {
      /** Project tree: boards → schematics → sheets, PCBs, panels, docs. */
      tree: (projectDir: string): Promise<Eprj3Tree> =>
        this.rawCall<Eprj3Tree>(`/api/eda/eprj3/tree?projectDir=${enc(projectDir)}`),

      /** One file (`ref` empty = worktree, a hash = that revision). */
      file: (projectDir: string, relPath: string, ref?: string): Promise<Eprj3FilePayload> => {
        const refQuery = ref ? `&ref=${enc(ref)}` : "";
        return this.rawCall<Eprj3FilePayload>(
          `/api/eda/eprj3/file?projectDir=${enc(projectDir)}&relPath=${enc(relPath)}${refQuery}`,
        );
      },

      /** Commit timeline with per-commit EDA stats. */
      gitHistory: (projectDir: string, limit = 30): Promise<Eprj3GitHistory> =>
        this.rawCall<Eprj3GitHistory>(
          `/api/eda/eprj3/git?kind=history&projectDir=${enc(projectDir)}&limit=${limit}`,
        ),

      /** EDA-aware diff, optionally for one file and/or one commit pair. */
      gitDiff: (input: {
        projectDir: string;
        baseRef?: string;
        headRef?: string;
        relPath?: string;
      }): Promise<Eprj3GitDiff> => {
        const query = new URLSearchParams({
          kind: "diff",
          projectDir: input.projectDir,
        });
        if (input.baseRef) query.set("baseRef", input.baseRef);
        if (input.headRef) query.set("headRef", input.headRef);
        if (input.relPath) query.set("relPath", input.relPath);
        return this.rawCall<Eprj3GitDiff>(`/api/eda/eprj3/git?${query.toString()}`);
      },
    },

    workspace: {
      /** Commit a checkpoint (session digest + drawings) for a project. */
      checkpoint: (projectDir: string, message?: string): Promise<{ ok: boolean; error?: string }> =>
        this.rawCall(`/api/eda/workspace`, {
          method: "POST",
          body: JSON.stringify({ action: "checkpoint", projectDir, message: message ?? "" }),
        }),

      /** `git init` inside an imported `.eprj3` folder. */
      gitInit: (projectDir: string): Promise<{ ok: boolean; error?: string }> =>
        this.rawCall(`/api/eda/workspace`, {
          method: "POST",
          body: JSON.stringify({ action: "git-init", projectDir }),
        }),
    },

    /**
     * Worktree 选优台 (M2-B). Candidates live outside the project; the daemon
     * validates every path against its own whitelist.
     */
    worktrees: {
      list: (projectDir: string): Promise<WorktreeList> =>
        this.rawCall<WorktreeList>(
          `/api/eda/worktrees?kind=list&projectDir=${enc(projectDir)}`,
        ),

      tree: (projectDir: string, name: string): Promise<Eprj3Tree> =>
        this.rawCall<Eprj3Tree>(
          `/api/eda/worktrees?kind=tree&projectDir=${enc(projectDir)}&name=${enc(name)}`,
        ),

      /** One file of a worktree (`ref` empty = its working tree). */
      file: (
        projectDir: string,
        name: string,
        relPath: string,
        ref?: string,
      ): Promise<Eprj3FilePayload> => {
        const query = new URLSearchParams({ kind: "file", projectDir, name, relPath });
        if (ref) query.set("ref", ref);
        return this.rawCall<Eprj3FilePayload>(`/api/eda/worktrees?${query.toString()}`);
      },

      /** Semantic diff inside one worktree (base defaults to its main branch). */
      diff: (input: {
        projectDir: string;
        name: string;
        baseRef?: string;
        headRef?: string;
        relPath?: string;
      }): Promise<Eprj3GitDiff> => {
        const query = new URLSearchParams({
          kind: "diff",
          projectDir: input.projectDir,
          name: input.name,
        });
        if (input.baseRef) query.set("baseRef", input.baseRef);
        if (input.headRef) query.set("headRef", input.headRef);
        if (input.relPath) query.set("relPath", input.relPath);
        return this.rawCall<Eprj3GitDiff>(`/api/eda/worktrees?${query.toString()}`);
      },

      /** Quantified score card of one candidate. */
      score: (projectDir: string, name: string): Promise<WorktreeScore> =>
        this.rawCall<WorktreeScore>(
          `/api/eda/worktrees?kind=score&projectDir=${enc(projectDir)}&name=${enc(name)}`,
        ),

      create: (
        projectDir: string,
        name: string,
        baseRef?: string,
      ): Promise<{ created?: boolean; worktree?: WorktreeEntry | null; error?: string }> =>
        this.rawCall(`/api/eda/worktrees`, {
          method: "POST",
          body: JSON.stringify({
            action: "create",
            projectDir,
            name,
            ...(baseRef ? { baseRef } : {}),
          }),
        }),

      remove: (
        projectDir: string,
        name: string,
        force = false,
      ): Promise<{ removed?: boolean; error?: string }> =>
        this.rawCall(`/api/eda/worktrees`, {
          method: "POST",
          body: JSON.stringify({ action: "remove", projectDir, name, force }),
        }),

      merge: (
        projectDir: string,
        name: string,
        deleteAfterMerge = false,
      ): Promise<WorktreeMergeResult> =>
        this.rawCall(`/api/eda/worktrees`, {
          method: "POST",
          body: JSON.stringify({ action: "merge", projectDir, name, deleteAfterMerge }),
        }),
    },

    /**
     * 文件级合并工作台 (M2-B). Sessions come from the migration state; these
     * calls compare one session's two sides and apply or drop it.
     */
    merge: {
      /** Four-state file comparison of one session. */
      files: (sessionId: string): Promise<MergeComparison> =>
        this.rawCall<MergeComparison>(
          "/api/eda/migration/merge?kind=files&sessionId=" + enc(sessionId),
        ),

      /** Semantic diff of one file: local on the left, incoming on the right. */
      diff: (sessionId: string, relPath: string): Promise<MergeFileDiff> => {
        const query = new URLSearchParams({ kind: "diff", sessionId, relPath });
        return this.rawCall<MergeFileDiff>("/api/eda/migration/merge?" + query.toString());
      },

      /** One side's file content, for the offline viewer. */
      file: (sessionId: string, relPath: string, side: MergeSide): Promise<Eprj3FilePayload> => {
        const query = new URLSearchParams({ kind: "file", sessionId, relPath, side });
        return this.rawCall<Eprj3FilePayload>("/api/eda/migration/merge?" + query.toString());
      },

      /** Write the picked files, run the gate and commit one revertible record. */
      apply: (input: {
        sessionId: string;
        choices?: Record<string, MergeChoice>;
        message?: string;
        force?: boolean;
      }): Promise<MergeApplyResult> =>
        this.rawCall("/api/eda/migration/merge", {
          method: "POST",
          body: JSON.stringify({ action: "apply", ...input }),
        }),

      /** Drop the session and its isolated copy of the incoming project. */
      abort: (sessionId: string): Promise<{ aborted?: boolean; error?: string }> =>
        this.rawCall("/api/eda/migration/merge", {
          method: "POST",
          body: JSON.stringify({ action: "abort", sessionId }),
        }),
    },
  };
}

/** Default singleton for the web app (same-origin, HttpOnly cookie). */
export const pinion = new PinionClient();

export type { CallContext, PiModel, AgentMessage };
