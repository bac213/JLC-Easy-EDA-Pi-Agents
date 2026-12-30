import type { ZipInputEntry } from "../zip";
import type {
  AuditBundleManifest,
  AuditReplayStep,
  AuditTimelineEvent,
  OpsLedgerEntry,
} from "./types";

export const CANVAS_REPLAY_SCHEMA = "eda-canvas-replay/v2" as const;
export const CANVAS_SNAPSHOT_SCHEMA = "eda-canvas-snapshot/v1" as const;
export const REPLAY_EXECUTOR_MIN_VERSION = "1.0.0" as const;

const ANON_NET_RE = /^\$\d*N\d+$/i;

function mmToMil(mm: number): number {
  return mm / 0.0254;
}

function entryDataToUtf8(entry: ZipInputEntry | undefined): string | null {
  if (!entry) return null;
  if (typeof entry.data === "string") return entry.data;
  if (Buffer.isBuffer(entry.data)) return entry.data.toString("utf8");
  return Buffer.from(entry.data).toString("utf8");
}

function extractModuleTargetPages(planYamlText: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!planYamlText) return map;
  let currentId: string | null = null;
  for (const rawLine of planYamlText.split(/\r?\n/)) {
    const idMatch = rawLine.match(/^\s*-\s*id:\s*["']?([^"'\s#]+)["']?/);
    if (idMatch) {
      currentId = idMatch[1]!;
      continue;
    }
    const pageMatch = rawLine.match(/^\s*target_page:\s*["']?([^"'#\r\n]+?)["']?\s*$/);
    if (pageMatch && currentId) {
      map.set(currentId, pageMatch[1]!.trim());
    }
  }
  return map;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function extractPagesFromSteps(
  steps: AuditReplayStep[],
  modulePageMap: Map<string, string>,
): Array<{ name: string }> {
  const seen = new Set<string>();
  const pages: Array<{ name: string }> = [];
  const addPage = (name: unknown) => {
    const clean = typeof name === "string" ? name.trim() : "";
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    pages.push({ name: clean });
  };
  for (const s of steps) {
    if (s.endpoint.startsWith("/api/eda/sch/") && isRecord(s.body)) {
      addPage(s.body.target_page);
    }
  }
  for (const pg of modulePageMap.values()) addPage(pg);
  return pages;
}

function extractSandboxOverrides(
  ledgerEntries: OpsLedgerEntry[],
  sessionEntries: ZipInputEntry[],
  planSteps: AuditReplayStep[],
): Array<Record<string, unknown>> {
  const commitMeta = new Map<string, { target_page: string; block_id: number; refs: unknown[]; work: unknown[] }>();
  const sessionToPage = new Map<string, string>();

  for (const s of planSteps) {
    if (s.endpoint === "/api/eda/sch/block-commit" && isRecord(s.body)) {
      const page = typeof s.body.target_page === "string" ? s.body.target_page.trim() : "";
      const blockId = Number(s.body.block_id);
      if (page && Number.isFinite(blockId)) {
        const key = `${page}::${blockId}`;
        commitMeta.set(key, {
          target_page: page,
          block_id: blockId,
          refs: Array.isArray(s.body.refs) ? s.body.refs : [],
          work: Array.isArray(s.body.work) ? s.body.work : [],
        });
        if (s.session_id) sessionToPage.set(s.session_id, page);
      }
    }
  }

  const winningByKey = new Map<string, Record<string, unknown>>();

  for (const e of ledgerEntries) {
    if (e.endpoint !== "/api/eda/sch/block-sandbox" || !e.ok || !isRecord(e.request)) continue;
    const req = e.request;
    const page = typeof req.target_page === "string" ? req.target_page.trim() : "";
    const blockId = Number(req.block_id);
    if (!page || !Number.isFinite(blockId)) continue;
    const hasOverride =
      (Array.isArray(req.components) && req.components.length > 0) ||
      (Array.isArray(req.wire_paths) && req.wire_paths.length > 0) ||
      (Array.isArray(req.flag_overrides) && req.flag_overrides.length > 0);
    if (!hasOverride) continue;
    const key = `${page}::${blockId}`;
    const meta = commitMeta.get(key);
    winningByKey.set(key, {
      target_page: page,
      block_id: blockId,
      refs: Array.isArray(req.refs) ? req.refs : meta?.refs ?? [],
      work: Array.isArray(req.work) ? req.work : meta?.work ?? [],
      ...(Array.isArray(req.components) && req.components.length ? { components: req.components } : {}),
      ...(Array.isArray(req.wire_paths) && req.wire_paths.length ? { wire_paths: req.wire_paths } : {}),
      ...(Array.isArray(req.flag_overrides) && req.flag_overrides.length ? { flag_overrides: req.flag_overrides } : {}),
      source: "ops_ledger",
    });
  }

  // Fallback: inspect sanitized session JSONLs in case a caller ran before block-sandbox ledger capture
  for (const ent of sessionEntries) {
    if (!/^sessions\/.+\.jsonl$/.test(ent.path)) continue;
    const text = entryDataToUtf8(ent);
    if (!text) continue;
    const guessedPage =
      [...sessionToPage.entries()].find(([sid]) => ent.path.includes(sid))?.[1] ?? null;
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(ev) || !isRecord(ev.message) || !Array.isArray(ev.message.content)) continue;
      for (const block of ev.message.content) {
        if (!isRecord(block) || block.type !== "toolCall" || block.name !== "eda_sch_place") continue;
        const args = block.arguments;
        if (!isRecord(args) || args.block_action !== "sandbox") continue;
        const blockId = Number(args.block_id);
        if (!Number.isFinite(blockId)) continue;
        const page = (typeof args.target_page === "string" && args.target_page.trim()) || guessedPage;
        if (!page) continue;
        const key = `${page}::${blockId}`;
        if (winningByKey.get(key)?.source === "ops_ledger") continue;
        const hasOverride =
          (Array.isArray(args.components) && args.components.length > 0) ||
          (Array.isArray(args.wire_paths) && args.wire_paths.length > 0) ||
          (Array.isArray(args.flag_overrides) && args.flag_overrides.length > 0);
        if (!hasOverride) continue;
        const meta = commitMeta.get(key);
        winningByKey.set(key, {
          target_page: page,
          block_id: blockId,
          refs: meta?.refs ?? [],
          work: meta?.work ?? [],
          ...(Array.isArray(args.components) && args.components.length ? { components: args.components } : {}),
          ...(Array.isArray(args.wire_paths) && args.wire_paths.length ? { wire_paths: args.wire_paths } : {}),
          ...(Array.isArray(args.flag_overrides) && args.flag_overrides.length ? { flag_overrides: args.flag_overrides } : {}),
          source: "session_transcript",
        });
      }
    }
  }

  return [...winningByKey.values()];
}

function isCanvasToolStep(step: AuditReplayStep): boolean {
  if (step.kind !== "mutate" || !step.replayable) return false;
  const ep = step.endpoint;
  if (
    ep.startsWith("/api/eda/sch/block-commit") ||
    ep.startsWith("/api/eda/sch/place") ||
    ep.startsWith("/api/eda/sch/connect") ||
    ep.startsWith("/api/eda/sch/edit") ||
    ep.startsWith("/api/eda/sch/tidy") ||
    ep.startsWith("/api/eda/pcb/board-outline") ||
    ep.startsWith("/api/eda/pcb/patch") ||
    ep.startsWith("/api/eda/pcb/apply")
  ) {
    return true;
  }
  if (ep === "/api/eda/pcb/tools/run") {
    if (!isRecord(step.body)) return true;
    if (step.body.read_only === true) return false;
    const toolId =
      typeof step.body.tool_id === "string"
        ? step.body.tool_id
        : typeof step.body.tool === "string"
          ? step.body.tool
          : "";
    if (toolId) {
      return !/^(inspect\.|probe\.|diag\.|check\.|stats\.|export\.)/i.test(toolId);
    }
    const script = typeof step.body.script === "string" ? step.body.script : "";
    if (
      script &&
      !/\b(create|modify|delete|move|moveParts|rotate|remove|place|setAttribute|setState_\w*|importChanges|applyPatch|update)\b/i.test(
        script,
      )
    ) {
      return false;
    }
    return true;
  }
  return false;
}

function buildCameraHint(step: AuditReplayStep): Record<string, unknown> {
  const ep = step.endpoint;
  const body = isRecord(step.body) ? step.body : null;
  if (ep.startsWith("/api/eda/sch/")) {
    const page = typeof body?.target_page === "string" && body.target_page.trim() ? body.target_page.trim() : null;
    return { doc: page || "$CURRENT_SCH", doc_type: "sch", phase: "both", mode: "fit_all" };
  }
  if (
    ep === "/api/eda/pcb/board-outline" &&
    Number.isFinite(Number(body?.width_mm)) &&
    Number.isFinite(Number(body?.height_mm))
  ) {
    const ox = Number(body?.origin_x_mm ?? 0);
    const oy = Number(body?.origin_y_mm ?? 0);
    const w = Number(body?.width_mm);
    const h = Number(body?.height_mm);
    return {
      doc: "$PCB",
      doc_type: "pcb",
      phase: "both",
      mode: "region_mil",
      box_mil: {
        left: mmToMil(ox - 4),
        right: mmToMil(ox + w + 4),
        top: mmToMil(oy + h + 4),
        bottom: mmToMil(oy - 4),
      },
    };
  }
  return { doc: "$PCB", doc_type: "pcb", phase: "both", mode: "fit_all" };
}

function sanitizeBeautyBody(step: AuditReplayStep): {
  body: Record<string, unknown>;
  nets_policy?: string;
  normalized?: string[];
} {
  const raw = isRecord(step.body) ? (structuredClone(step.body) as Record<string, unknown>) : {};
  const normalized: string[] = [];
  let nets_policy: string | undefined;

  if (step.endpoint === "/api/eda/pcb/tools/run") {
    const toolId = typeof raw.tool_id === "string" ? raw.tool_id : "";
    const params = isRecord(raw.params) ? raw.params : null;
    if (
      toolId === "route.rust_3d" &&
      params &&
      Array.isArray(params.nets) &&
      params.nets.some((n) => ANON_NET_RE.test(String(n)))
    ) {
      nets_policy = "live_non_gnd";
      delete params.nets;
    }
    if (toolId === "silk.auto_annotations" && params && params.use_reverse_bars === true) {
      params.use_reverse_bars = false;
      normalized.push("use_reverse_bars=false");
    }
    if (toolId === "silk.annotate" && params && Array.isArray(params.delete_text_ids)) {
      delete params.delete_text_ids;
      normalized.push("dropped_stale_delete_text_ids");
    }
    if (toolId === "route.rust_3d" || toolId === "pour.gnd_plane" || toolId === "via.stitch_gnd") {
      raw.apply = true;
    }
  }
  if ("cwd" in raw) delete raw.cwd;
  return {
    body: raw,
    ...(nets_policy ? { nets_policy } : {}),
    ...(normalized.length ? { normalized } : {}),
  };
}

function buildBeautyTrackFromSteps(planSteps: AuditReplayStep[]): Array<Record<string, unknown>> {
  const shots: Array<Record<string, unknown>> = [];
  const seenRouteFullBoard = new Set<string>();

  for (let i = 0; i < planSteps.length; i++) {
    const s = planSteps[i]!;
    if (!isCanvasToolStep(s)) continue;
    if (s.expected_ok === false) continue;
    const ep = s.endpoint;
    const b = isRecord(s.body) ? s.body : null;

    if (ep === "/api/eda/sch/edit" && (b?.action === "delete" || b?.action === "modify")) continue;
    if (ep === "/api/eda/sch/tidy") continue;
    if (ep === "/api/eda/pcb/patch" && b?.action === "undo") continue;
    if (ep === "/api/eda/pcb/tools/run") {
      const toolId = typeof b?.tool_id === "string" ? b.tool_id : "";
      const script = typeof b?.script === "string" ? b.script : "";
      if (script && /pcb-staged[\\/]+stg_/i.test(script)) continue;
      if (toolId === "route.ripup_nets") {
        const nets = isRecord(b?.params) && Array.isArray(b.params.nets) ? b.params.nets : [];
        if (nets.length > 0 && nets.every((n) => ANON_NET_RE.test(String(n)))) continue;
      }
      if (toolId === "silk.annotate") {
        const p = isRecord(b?.params) ? b.params : {};
        const hasAction =
          (Array.isArray(p.move_designators) && p.move_designators.length > 0) ||
          (Array.isArray(p.add_texts) && p.add_texts.length > 0) ||
          (Array.isArray(p.add_fills) && p.add_fills.length > 0) ||
          (Array.isArray(p.add_polylines) && p.add_polylines.length > 0);
        if (!hasAction) continue;
      }
    }

    const { body, nets_policy, normalized } = sanitizeBeautyBody(s);
    if (nets_policy === "live_non_gnd") {
      const layers = isRecord(body.params) && Array.isArray(body.params.layers) ? body.params.layers : [1, 2];
      const sig = `${String(body.tool_id ?? "")}:${JSON.stringify(layers)}`;
      if (seenRouteFullBoard.has(sig)) continue;
      seenRouteFullBoard.add(sig);
    }

    const label =
      ep === "/api/eda/pcb/tools/run" && typeof body.tool_id === "string"
        ? `PCB ${body.tool_id}`
        : ep === "/api/eda/sch/block-commit"
          ? `SCH ${String(body.target_page ?? "")} #${String(body.block_id ?? "")}`.trim()
          : ep.replace("/api/eda/", "");

    shots.push({
      shot: shots.length + 1,
      origin_step: s.step || i + 1,
      role: s.role || "general",
      kind: "tool_compat",
      method: s.method.toUpperCase(),
      endpoint: ep,
      label,
      body,
      ...(nets_policy ? { nets_policy } : {}),
      ...(normalized ? { normalized } : {}),
      camera: buildCameraHint(s),
    });
  }

  return shots;
}

export function buildCanvasReplayV2(opts: {
  manifest: AuditBundleManifest;
  replaySteps: AuditReplayStep[];
  ledgerEntries: OpsLedgerEntry[];
  timeline: AuditTimelineEvent[];
  sessionEntries: ZipInputEntry[];
  workspaceEntries: ZipInputEntry[];
  canvasSnapshot?: {
    schema: string;
    easyeda_version?: string | null;
    meta?: Record<string, unknown>;
    native_ops: Array<Record<string, unknown>>;
  } | null;
}): Record<string, unknown> {
  const wsByPath = new Map<string, ZipInputEntry>();
  for (const ent of opts.workspaceEntries) wsByPath.set(ent.path, ent);

  const planYamlText = entryDataToUtf8(wsByPath.get("workspace/.eda-agent/plan.yaml"));
  const pcbConstraintsYaml = entryDataToUtf8(wsByPath.get("workspace/.eda-agent/pcb-constraints.yaml"));
  const modulePageMap = extractModuleTargetPages(planYamlText);
  const pages = extractPagesFromSteps(opts.replaySteps, modulePageMap);

  const modules: Array<{ module_id: string; target_page: string | null; circuit_yaml: string }> = [];
  for (const key of [...wsByPath.keys()].sort()) {
    const m = key.match(/^workspace\/\.eda-agent\/modules\/([^/]+)\/circuit\.yaml$/);
    if (!m) continue;
    const yamlText = entryDataToUtf8(wsByPath.get(key));
    if (!yamlText) continue;
    modules.push({
      module_id: m[1]!,
      target_page: modulePageMap.get(m[1]!) ?? null,
      circuit_yaml: yamlText,
    });
  }

  const sandboxOverrides = extractSandboxOverrides(opts.ledgerEntries, opts.sessionEntries, opts.replaySteps);
  const hasNativeSnapshot =
    Boolean(opts.canvasSnapshot) &&
    opts.canvasSnapshot?.schema === CANVAS_SNAPSHOT_SCHEMA &&
    Array.isArray(opts.canvasSnapshot.native_ops) &&
    opts.canvasSnapshot.native_ops.length > 0;

  const beautyShots = buildBeautyTrackFromSteps(opts.replaySteps);

  const drama: Array<Record<string, unknown>> = [];
  for (const ev of opts.timeline) {
    const isDrama =
      ev.kind === "cot_circuit_breaker" ||
      ev.kind === "compaction" ||
      ((ev.kind === "tool_result" || ev.kind === "daemon_op") && Boolean(ev.isError));
    if (!isDrama) continue;
    drama.push({
      shot: drama.length + 1,
      seq: ev.seq ?? null,
      ts: ev.ts || null,
      role: ev.role || "general",
      kind: ev.kind,
      is_error: Boolean(ev.isError),
      title:
        ev.kind === "cot_circuit_breaker"
          ? "思考熔断"
          : ev.kind === "compaction"
            ? "上下文压缩"
            : `${ev.toolName || ev.endpoint || "op"} 报错`,
      detail: String(ev.resultPreview || ev.text || "")
        .replace(/[A-Za-z]:[\\/][^'"\s]*[\\/]workspaces[\\/][0-9a-f]{24,}[\\/]?/gi, "<workspace>/")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160),
      media_ref: Array.isArray(ev.mediaRefs) && ev.mediaRefs[0] ? ev.mediaRefs[0] : null,
    });
  }

  const ops = opts.replaySteps
    .filter((s) => isCanvasToolStep(s))
    .map((s, i) => ({
      shot: i + 1,
      origin_step: s.step || i + 1,
      role: s.role || "general",
      endpoint: s.endpoint,
      expected_ok: typeof s.expected_ok === "boolean" ? s.expected_ok : null,
      camera: buildCameraHint(s),
    }));

  return {
    schema: CANVAS_REPLAY_SCHEMA,
    generated_at: opts.manifest.exported_at,
    bundle_id: opts.manifest.bundle_id,
    project: {
      name: opts.manifest.project.name,
      domain: opts.manifest.project.domain,
    },
    version_contract: {
      producer_version: opts.manifest.environment.pinion_version || null,
      git_commit: opts.manifest.environment.git_commit || null,
      easyeda_version: opts.canvasSnapshot?.easyeda_version ?? null,
      min_executor_version: REPLAY_EXECUTOR_MIN_VERSION,
      execution_mode: hasNativeSnapshot ? "native_ir" : "tool_compat",
    },
    preflight: {
      pages,
      modules,
      sandbox_overrides: sandboxOverrides,
      ...(pcbConstraintsYaml ? { pcb_constraints_yaml: pcbConstraintsYaml } : {}),
      recommended_timeout_ms: 180000,
    },
    camera_defaults: {
      pre_zoom: true,
      post_zoom: true,
      unit: "mil",
    },
    tracks: {
      beauty: hasNativeSnapshot ? opts.canvasSnapshot!.native_ops : beautyShots,
      beauty_tool_compat: beautyShots,
      director: { ops, drama },
    },
    ...(hasNativeSnapshot ? { snapshot_meta: opts.canvasSnapshot!.meta ?? {} } : {}),
  };
}
