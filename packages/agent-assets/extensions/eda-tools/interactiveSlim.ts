import {
  compactJson,
  resolveTrackAThresholdBytes,
  stableHash,
  utf8Bytes,
  writeOffloadYaml,
  type OffloadReceipt,
} from "./offload";

export interface VoxelLegendEntryState {
  hash: string;
  compact: string;
}

export interface VoxelTicketSnapshot {
  gridSig: string;
  legendByRef: Map<string, VoxelLegendEntryState>;
  traceLegendSig: string;
  viaPocketsSig: string;
}

export interface InteractiveSlimState {
  voxelByTicket: Map<string, VoxelTicketSnapshot>;
}

export function createInteractiveSlimState(): InteractiveSlimState {
  return {
    voxelByTicket: new Map(),
  };
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function numFmt(v: unknown): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "?";
  // Preserve 1-um precision (3 decimals) so small offsets like 0.002mm never collapse to 0
  const rounded = Math.round(v * 1000) / 1000;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function numberLosesPrecision(v: unknown): boolean {
  if (typeof v !== "number" || !Number.isFinite(v)) return false;
  return Math.abs(v - Math.round(v * 1000) / 1000) > 1e-9;
}

interface DegradationItem {
  code?: string;
  severity?: string;
  summary?: string;
}

function degradationKey(d: unknown): string {
  const o = asObj(d);
  if (!o) return String(d ?? "");
  return `${String(o.code ?? "")}|${String(o.severity ?? "")}|${String(o.summary ?? "")}`;
}

function countDegradations(items: unknown[]): { blocker: number; warn: number } {
  let blocker = 0;
  let warn = 0;
  for (const item of items) {
    const o = asObj(item);
    if (o?.severity === "blocker") blocker += 1;
    else warn += 1;
  }
  return { blocker, warn };
}

function slimMetricsDiff(raw: unknown, includeAfter: boolean): unknown {
  const o = asObj(raw);
  if (!o) return raw;
  const out: Record<string, unknown> = {};
  if (Array.isArray(o.badges)) out.badges = o.badges;
  if (includeAfter && o.after !== undefined) out.after = o.after;
  return Object.keys(out).length > 0 ? out : raw;
}

/**
 * Track A · `eda_pcb_trial_edit` write-time slimmer.
 *
 * Cuts ~75%-84% vs pretty JSON with zero extra read turns:
 * - Drops cumulative `edits` history array (already present in prior turns + `edit` + `step_count`)
 * - Drops `degradations_before`; if `degradations_after` is unchanged vs `before`, replaces both with
 *   `degradations_unchanged: true` + `degradations_count` (compatible with updated PcbChatToolCard)
 * - Keeps `degradations_after` + compact `degradations_diff` whenever degradations actually changed
 * - Strips redundant `before` snapshots from `metrics_diff` & `step_metrics_diff` (keeping `badges` + `after`)
 */
export function slimTrialEditResult(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (
      k === "edits" ||
      k === "degradations_before" ||
      k === "degradations_after" ||
      k === "metrics_diff" ||
      k === "step_metrics_diff"
    ) {
      continue;
    }
    if (v !== undefined) out[k] = v;
  }

  if (meta.metrics_diff !== undefined) {
    out.metrics_diff = slimMetricsDiff(meta.metrics_diff, true);
  }
  if (meta.step_metrics_diff !== undefined) {
    const stepSlim = slimMetricsDiff(meta.step_metrics_diff, false);
    const stepObj = asObj(stepSlim);
    if (stepObj && Array.isArray(stepObj.badges) && stepObj.badges.length > 0) {
      out.step_metrics_diff = stepObj;
    }
  }

  const hasBefore = Array.isArray(meta.degradations_before);
  const hasAfter = Array.isArray(meta.degradations_after);
  if (hasAfter) {
    const afterList = meta.degradations_after as DegradationItem[];
    const counts = countDegradations(afterList);
    if (hasBefore) {
      const beforeList = meta.degradations_before as DegradationItem[];
      // Use multiset counts so duplicate identical degradations (e.g. 2 -> 1) are never falsely reported unchanged
      const beforeCounts = new Map<string, { count: number; label: string }>();
      for (const d of beforeList) {
        const key = degradationKey(d);
        const cur = beforeCounts.get(key);
        if (cur) cur.count += 1;
        else beforeCounts.set(key, { count: 1, label: String(d.summary ?? d.code ?? "") });
      }
      const afterCounts = new Map<string, { count: number; label: string }>();
      for (const d of afterList) {
        const key = degradationKey(d);
        const cur = afterCounts.get(key);
        if (cur) cur.count += 1;
        else afterCounts.set(key, { count: 1, label: String(d.summary ?? d.code ?? "") });
      }

      const resolved: string[] = [];
      for (const [key, info] of beforeCounts.entries()) {
        const diff = info.count - (afterCounts.get(key)?.count ?? 0);
        for (let i = 0; i < diff; i++) resolved.push(info.label);
      }
      const added: string[] = [];
      for (const [key, info] of afterCounts.entries()) {
        const diff = info.count - (beforeCounts.get(key)?.count ?? 0);
        for (let i = 0; i < diff; i++) added.push(info.label);
      }

      if (resolved.length === 0 && added.length === 0) {
        out.degradations_unchanged = true;
        out.degradations_count = counts;
        const blockerCodes = afterList
          .filter((d) => asObj(d)?.severity === "blocker")
          .map((d) => String(d.code ?? d.summary ?? "").slice(0, 48))
          .filter(Boolean);
        if (blockerCodes.length > 0) out.blocker_codes = blockerCodes;
      } else {
        out.degradations_after = afterList;
        out.degradations_diff = {
          ...(resolved.length > 0 ? { resolved } : {}),
          ...(added.length > 0 ? { added } : {}),
        };
      }
    } else {
      out.degradations_after = afterList;
    }
  }

  return out;
}

function formatCompactMove(m: unknown): string {
  const o = asObj(m);
  if (!o) return String(m ?? "");
  const ref = String(o.ref ?? "?");
  const name = String(o.name ?? "").slice(0, 18);
  const net = String(o.net ?? "");
  const pin = o.target_pin !== undefined && o.target_pin !== null && String(o.target_pin) !== "" ? `pin${o.target_pin}` : "";
  const rot = o.rotation !== undefined ? `rot${o.rotation}` : "";
  const rotFlag = o.rotatable === false ? "F" : "R";
  const center = Array.isArray(o.center_mm) ? `xy[${numFmt(o.center_mm[0])},${numFmt(o.center_mm[1])}]` : "";
  const size = Array.isArray(o.size_mm) ? `sz[${numFmt(o.size_mm[0])},${numFmt(o.size_mm[1])}]` : "";
  const mm = o.mm !== undefined ? `mm${numFmt(o.mm)}` : "";
  const flags: string[] = [];
  if (o.locked === true) flags.push("LOCK");
  if (o.dnp === true) flags.push("DNP");
  return [ref, name, net, pin, rot, rotFlag, center, size, mm, ...flags].filter(Boolean).join("|");
}

function formatCompactPin(p: unknown): string {
  const o = asObj(p);
  if (!o) return String(p ?? "");
  const pin = String(o.pin ?? o.number ?? "?");
  const net = String(o.net ?? "");
  const xy = Array.isArray(o.xy_mm) ? `@[${numFmt(o.xy_mm[0])},${numFmt(o.xy_mm[1])}]` : "";
  return `${pin}:${net}${xy}`;
}

function formatCompactBlockedRoute(item: unknown): string {
  const o = asObj(item);
  if (!o) return String(item ?? "");
  const kind = String(o.kind ?? "");
  const ref = String(o.ref ?? "");
  const pin = o.pin !== undefined ? `.${o.pin}` : "";
  const net = o.net ? `(${o.net})` : "";
  const reason = o.reason ? `:${o.reason}` : "";
  return `${kind} ${ref}${pin}${net}${reason}`.trim();
}

/**
 * Track A · `eda_pcb_inspect_selection` hybrid write-time slimmer + full `.yaml` offload.
 *
 * Keeps everything the PCB Layout agent needs immediately (anchor, metrics, degradations,
 * dense 1-line-per-part `moves_compact`, top blocked routes, workbench_url, ticket, proposal_id)
 * well under 5 KB (also preventing ToolCallCard's 6000-char UI truncation from breaking PcbChatToolCard!),
 * while persisting the full raw snapshot (all anchor pins, exact pad bounds, all blocked routes) to `.yaml`.
 */
export function slimInspectSelectionResult(
  meta: Record<string, unknown>,
  opts: { cwd: string; sessionId?: string; offloadThresholdBytes?: number },
): Record<string, unknown> {
  const compactOriginalBytes = utf8Bytes(compactJson(meta));
  const threshold = opts.offloadThresholdBytes ?? resolveTrackAThresholdBytes(4096);

  const anchorObj = asObj(meta.anchor);
  const movesArr = asArr(meta.moves);
  const skippedArr = asArr(meta.skipped);
  const routesObj = asObj(meta.routes_summary);
  const gnnObj = asObj(meta.gnn_prior);

  const anchorPins = asArr(anchorObj?.pins);
  const pinPrecisionLoss = anchorPins.some((p) => {
    const xy = asObj(p)?.xy_mm;
    return Array.isArray(xy) && (numberLosesPrecision(xy[0]) || numberLosesPrecision(xy[1]));
  });
  const moveLossy = movesArr.some((m) => {
    const mo = asObj(m);
    if (!mo) return false;
    if (mo.pads !== undefined || mo.bounds_mm !== undefined) return true;
    if (typeof mo.name === "string" && mo.name.length > 18) return true;
    if (numberLosesPrecision(mo.mm)) return true;
    if (Array.isArray(mo.center_mm) && (numberLosesPrecision(mo.center_mm[0]) || numberLosesPrecision(mo.center_mm[1]))) return true;
    if (Array.isArray(mo.size_mm) && (numberLosesPrecision(mo.size_mm[0]) || numberLosesPrecision(mo.size_mm[1]))) return true;
    return false;
  });

  const microSummaryObj = asObj(meta.micro_summary);
  const microJudgeObj = asObj(meta.micro_judge);
  const hasLossyReduction =
    anchorPins.length > 24 ||
    pinPrecisionLoss ||
    moveLossy ||
    skippedArr.length > 16 ||
    asArr(routesObj?.blocked_items).length > 12 ||
    asArr(meta.nearby_obstacles).length > 10 ||
    asArr(meta.brief_evidence).length > 10 ||
    asArr(gnnObj?.roles).length > 32 ||
    asArr(gnnObj?.shared_rail_suggestions).length > 10 ||
    asArr(gnnObj?.top_templates).length > 3 ||
    Boolean(microSummaryObj) ||
    asArr(microJudgeObj?.alerts).length > 4;

  let receipt: OffloadReceipt | null = null;
  if ((compactOriginalBytes > threshold || hasLossyReduction) && opts.cwd) {
    const anchorTag = typeof anchorObj?.ref === "string" ? anchorObj.ref : undefined;
    receipt = writeOffloadYaml({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      toolName: "eda_pcb_inspect_selection",
      tag: anchorTag,
      data: meta,
      originalBytes: compactOriginalBytes,
    });
  }

  // Lossless invariant: if lossy reduction was needed and offload failed/unavailable, keep full compact payload
  if (hasLossyReduction && !receipt) {
    return meta;
  }

  const out: Record<string, unknown> = {};
  const passthroughKeys = [
    "ok",
    "reused_live_ticket",
    "layout_mode",
    "switched_candidate",
    "work_order_mode",
    "module_id",
    "dispatch_epoch",
    "work_order_engine",
    "virtual_anchor_move",
    "module_anchors",
    "session",
    "session_title",
    "ticket",
    "proposal_id",
    "workbench_url",
    "coord_convention",
    "gap_mm",
    "metrics",
    "degradations",
    "schematic_pages",
    "likely_schematic_page",
    "assembly_clearances",
    "warning",
    "note",
    "summary",
  ];
  for (const k of passthroughKeys) {
    if (meta[k] !== undefined && meta[k] !== null) {
      out[k] = meta[k];
    }
  }

  // Compact Micro + Micro-Judge neural showdown summary
  const microObj = asObj(meta.micro_summary);
  if (microObj) {
    const cands = asArr(microObj.candidates).map((c) => {
      const co = asObj(c);
      if (!co) return String(c ?? "");
      const scoreTxt = co.critic_score !== null && co.critic_score !== undefined ? `judge=${numFmt(co.critic_score)}` : "";
      const routeTxt = co.routed ? `cu=${String(co.routed)}` : "";
      const viaTxt = co.vias !== undefined ? `via=${String(co.vias)}` : "";
      const wireTxt = co.wire_mm !== undefined ? `wl=${numFmt(co.wire_mm)}mm` : "";
      return [String(co.label ?? "?"), scoreTxt, routeTxt, viaTxt, wireTxt].filter(Boolean).join("|");
    });
    out.micro_summary = {
      tier: microObj.tier,
      flow_model_id: microObj.flow_model_id,
      judge_model_id: microObj.judge_model_id,
      k: `${String(microObj.k_legalized ?? 0)}/${String(microObj.k_sampled ?? 0)}`,
      winner_label: microObj.winner_label,
      winner_source: microObj.winner_source,
      neural_beat_relaxed: microObj.neural_beat_relaxed,
      ...(microObj.nms_triggered ? { nms_pair_distance_mm: microObj.nms_pair_distance_mm } : {}),
      ...(microObj.fallback_reason ? { fallback_reason: microObj.fallback_reason } : {}),
      ...(cands.length > 0 ? { candidates_compact: cands } : {}),
    };
  }

  // Compact Micro-Judge report (keep status/scores + top 4 concise alerts so payload stays well under 5 KB)
  if (microJudgeObj) {
    const rawAlerts = asArr(microJudgeObj.alerts);
    const alertsCompact = rawAlerts.slice(0, 4).map((a) => {
      const ao = asObj(a);
      if (!ao) return String(a ?? "");
      return `${String(ao.ref ?? "?")}:${String(ao.defect ?? "?")}(${numFmt(ao.prob)},${String(ao.severity ?? "warn")})@${String(ao.target_pin ?? "")} ${String(ao.hint ?? "").slice(0, 48)}`.trim();
    });
    out.micro_judge = {
      status: microJudgeObj.status,
      judge_model_id: microJudgeObj.judge_model_id,
      layout_score: microJudgeObj.layout_score,
      pref_score: microJudgeObj.pref_score,
      pred_routed_ratio: microJudgeObj.pred_routed_ratio,
      pred_vias: microJudgeObj.pred_vias,
      ...(alertsCompact.length > 0 ? { alerts_compact: alertsCompact } : {}),
      ...(rawAlerts.length > 4 ? { alerts_omitted: rawAlerts.length - 4 } : {}),
      latency_ms: microJudgeObj.latency_ms,
    };
  }

  // Keep non-empty optional lists
  for (const k of ["nearby_obstacles", "brief_evidence"] as const) {
    const arr = asArr(meta[k]);
    if (arr.length > 0) {
      out[k] = arr.length <= 10 ? arr : arr.slice(0, 10);
      if (arr.length > 10) out[`${k}_omitted`] = arr.length - 10;
    }
  }

  // Compact anchor (keep ref/name/bounds_mm + up to 24 compact pins)
  const anchor = asObj(meta.anchor);
  if (anchor) {
    const pins = asArr(anchor.pins);
    out.anchor = {
      ref: anchor.ref,
      name: anchor.name,
      bounds_mm: anchor.bounds_mm,
      ...(pins.length > 0
        ? {
            pin_count: pins.length,
            pins_compact: pins.slice(0, 24).map(formatCompactPin),
            ...(pins.length > 24 ? { pins_omitted: pins.length - 24 } : {}),
          }
        : {}),
    };
  }

  // Compact moves: 1 dense string per part (cuts 14.4 KB pretty / 7.2 KB compact -> ~1.6 KB)
  const moves = asArr(meta.moves);
  if (moves.length > 0) {
    out.moves_count = moves.length;
    out.moves_format = "ref|name|net|target_pin|rot|R/F|xy|sz|mm";
    out.moves_compact = moves.map(formatCompactMove);
  }

  // Compact skipped
  const skipped = asArr(meta.skipped);
  if (skipped.length > 0) {
    out.skipped = skipped.slice(0, 16).map((s) => {
      const o = asObj(s);
      return o ? `${String(o.ref ?? "?")}:${String(o.reason ?? "")}` : String(s ?? "");
    });
    if (skipped.length > 16) out.skipped_omitted = skipped.length - 16;
  }

  // Compact routes_summary
  const routes = asObj(meta.routes_summary);
  if (routes) {
    const blocked = asArr(routes.blocked_items);
    const maxBlocked = 12;
    out.routes_summary = {
      local_total: routes.local_total,
      local_blocked: routes.local_blocked,
      exit_total: routes.exit_total,
      exit_blocked: routes.exit_blocked,
      ...(blocked.length > 0
        ? {
            blocked_sample: blocked.slice(0, maxBlocked).map(formatCompactBlockedRoute),
            ...(blocked.length > maxBlocked ? { blocked_omitted: blocked.length - maxBlocked } : {}),
          }
        : {}),
    };
  }

  // Keep only non-empty persisted constraints
  const constraints = asObj(meta.persisted_constraints);
  if (constraints) {
    const slimC: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(constraints)) {
      if (Array.isArray(v) && v.length === 0) continue;
      if (v !== undefined && v !== null) slimC[k] = v;
    }
    if (Object.keys(slimC).length > 0) {
      out.persisted_constraints = slimC;
    }
  }

  // Compact inline GNN subcircuit prior (roles + Head 4 physical dist/chain + shared-rail advisory + Top-3 templates)
  const gnn = asObj(meta.gnn_prior);
  if (gnn) {
    const rolesArr = asArr(gnn.roles);
    const rolesCompact = rolesArr.slice(0, 32).map((item) => {
      const o = asObj(item);
      if (!o) return String(item ?? "");
      const tag = o.source === "rule_override" ? "*rule" : "";
      const own = asObj(o.top_owner);
      const ownTxt = own ? `->${String(own.ic ?? "")}.${String(own.pin ?? "")}` : "";
      const pp = asObj(o.placement_prior);
      const ppTxt =
        pp && typeof pp.pred_dist_mm === "number"
          ? `@${numFmt(pp.pred_dist_mm)}mm${typeof pp.chain_rank === "number" ? `#${numFmt(pp.chain_rank)}` : ""}`
          : "";
      return `${String(o.ref ?? "?")}:${String(o.role ?? "?")}(${numFmt(o.confidence)}${tag})${ownTxt}${ppTxt}`;
    });
    const sharedArr = asArr(gnn.shared_rail_suggestions);
    const sharedTop = sharedArr.slice(0, 10).map((item) => {
      const o = asObj(item);
      if (!o) return String(item ?? "");
      const cands = asArr(o.candidates)
        .slice(0, 2)
        .map((c) => {
          const co = asObj(c);
          return co ? `${String(co.target_ic ?? "")}.${String(co.target_pin ?? "")}(${numFmt(co.prob)})` : "";
        })
        .filter(Boolean)
        .join(",");
      return `${String(o.ref ?? "?")}(${String(o.net ?? "")})[${String(o.role ?? "")}]->${cands}`;
    });
    const tplsArr = asArr(gnn.top_templates);
    const tplsTop = tplsArr.slice(0, 3).map((item) => {
      const o = asObj(item);
      if (!o) return String(item ?? "");
      const rp = asObj(o.role_priors);
      const prioBits: string[] = [];
      if (rp) {
        for (const key of ["hf_decoupling", "bulk_decoupling", "rc_lc_filter_feed", "dcdc_power_loop", "xtal_load_cap"]) {
          const info = asObj(rp[key]);
          if (info && typeof info.dist_mm_median === "number") {
            const shortKey = key.replace("_decoupling", "").replace("_filter_feed", "").replace("_power_loop", "").replace("_load_cap", "");
            prioBits.push(`${shortKey}=${numFmt(info.dist_mm_median)}mm`);
          }
        }
      }
      return `#${String(o.rank ?? "")} ${String(o.template_id ?? "")}(${numFmt(o.score)},${String(o.ref_ic ?? "")})${prioBits.length ? " " + prioBits.join(" ") : ""}`;
    });
    out.gnn_prior = {
      engine: gnn.engine,
      ...(typeof gnn.arch === "string" ? { arch: gnn.arch } : {}),
      ...(typeof gnn.schematic_used === "boolean" ? { schematic_used: gnn.schematic_used } : {}),
      latency_ms: gnn.latency_ms,
      ...(rolesCompact.length ? { roles_compact: rolesCompact } : {}),
      ...(rolesArr.length > 32 ? { roles_omitted: rolesArr.length - 32 } : {}),
      ...(sharedTop.length ? { shared_rail_top: sharedTop } : {}),
      ...(tplsTop.length ? { templates_top: tplsTop } : {}),
    };
  }

  if (receipt) {
    out._offloaded = receipt;
  }

  return out;
}

function formatCompactLegendEntry(item: unknown): { ref: string; hash: string; compact: string } | null {
  const o = asObj(item);
  if (!o) return null;
  const ref = String(o.ref ?? o.symbol ?? "?");
  const sym = String(o.symbol ?? "?");
  const layer = o.layer !== undefined ? `L${o.layer}` : "";
  const rot = typeof o.rotation === "number" ? `rot${o.rotation}` : "";
  const cr = Array.isArray(o.col_range) ? `${o.col_range[0]}..${o.col_range[1]}` : "";
  const rr = Array.isArray(o.row_range) ? `${o.row_range[0]}..${o.row_range[1]}` : "";
  const range = cr && rr ? `[${cr},${rr}]` : "";
  const cc = Array.isArray(o.center_cell) ? `@(${o.center_cell[0]},${o.center_cell[1]})` : "";
  return {
    ref,
    hash: stableHash(o),
    compact: [`${sym}:${ref}`, layer, rot, range, cc].filter(Boolean).join(" "),
  };
}

function formatCompactTraceLegend(item: unknown): string {
  const o = asObj(item);
  if (!o) return String(item ?? "");
  const sym = String(o.symbol ?? "?");
  const net = String(o.net ?? "");
  const label = typeof o.display_label === "string" && o.display_label && o.display_label !== net ? `(${o.display_label})` : "";
  const layers = Array.isArray(o.layers) ? `L${o.layers.join(",")}` : "";
  const src = typeof o.source === "string" && o.source && o.source !== "proposed" ? `[${o.source}]` : "";
  return `${sym}:${net}${label} ${layers}${src}`.trim();
}

function formatCompactViaPockets(pockets: unknown[]): Array<[number, number]> | unknown[] {
  if (pockets.every((p) => asObj(p) && typeof asObj(p)!.col === "number" && typeof asObj(p)!.row === "number")) {
    return pockets.map((p) => {
      const o = asObj(p)!;
      return [o.col as number, o.row as number];
    });
  }
  return pockets;
}

function slimRoutingSummary(raw: unknown, stripPathCells: boolean): unknown {
  const o = asObj(raw);
  if (!o) return raw;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "unresolved_items" || k === "tracks" || v === undefined) continue;
    // Preserve `vias` and any other routing summary fields instead of silently dropping them
    out[k] = v;
  }
  const unresolved = asArr(o.unresolved_items);
  if (unresolved.length > 0) {
    out.unresolved_items = unresolved.map((u) => {
      const uo = asObj(u);
      if (!uo) return String(u ?? "");
      const conn = String(uo.conn ?? "");
      const net = uo.net ? `(${uo.net})` : "";
      const reason = uo.reason ? `:${uo.reason}` : "";
      return `${conn}${net}${reason}`.trim();
    });
  }
  const tracks = asArr(o.tracks);
  if (tracks.length > 0) {
    if (stripPathCells) {
      out.tracks_compact = tracks.map((t) => {
        const to = asObj(t);
        if (!to) return String(t ?? "");
        const sym = String(to.symbol ?? "");
        const net = String(to.net ?? "");
        const from = String(to.from ?? "");
        const dest = String(to.to ?? "");
        const layer = to.layer !== undefined ? `L${to.layer}` : "";
        const st = typeof to.status === "string" && to.status !== "proposed" ? `[${to.status}]` : "";
        return `${sym}:${net} ${from}->${dest} ${layer}${st}`.trim();
      });
    } else {
      out.tracks = tracks;
    }
  }
  return out;
}

/**
 * Track A · `eda_pcb_voxel_map` & `eda_pcb_voxel_plan` stateful write-time slimmer.
 *
 * - Always keeps full `layers` ASCII matrices verbatim (zero coordinate distortion, zero extra `read` turn!)
 * - Separates lossless `stableHash` change detection from compact display (catches 180° rotations & coord_convention changes)
 * - Updates baseline on valid empty arrays and explicitly emits `[]` when `trace_legend` / `via_pockets` clear
 * - When `tracks` includes `path_cells` and `cwd` is supplied, saves raw snapshot to `.yaml` before dropping `path_cells`
 *   (and falls back to keeping `tracks` if offload write fails while `cwd` was supplied)
 */
export function slimVoxelResult(
  meta: Record<string, unknown>,
  state: InteractiveSlimState,
  toolName: "eda_pcb_voxel_map" | "eda_pcb_voxel_plan",
  opts?: { cwd?: string; sessionId?: string },
): Record<string, unknown> {
  const ticket = typeof meta.ticket === "string" ? meta.ticket : "";
  const gm = asObj(meta.grid_meta);
  const gridSig = gm
    ? stableHash({
        cell_mm: gm.cell_mm,
        cols: gm.cols,
        rows: gm.rows,
        origin_mm: gm.origin_mm,
        top_y_mm: gm.top_y_mm,
        coord_convention: gm.coord_convention,
        symbol_guide: meta.symbol_guide,
      })
    : "";

  const hasLegendField = Array.isArray(meta.legend);
  const legendEntries = asArr(meta.legend)
    .map(formatCompactLegendEntry)
    .filter((x): x is { ref: string; hash: string; compact: string } => x !== null);
  const legendByRef = new Map<string, VoxelLegendEntryState>(
    legendEntries.map((e) => [e.ref, { hash: e.hash, compact: e.compact }]),
  );

  const hasTraceLegendField = Array.isArray(meta.trace_legend);
  const compactTraceLegend = asArr(meta.trace_legend).map(formatCompactTraceLegend);
  const traceLegendSig = stableHash(hasTraceLegendField ? meta.trace_legend : null);

  const hasViaPocketsField = Array.isArray(meta.via_pockets);
  const compactViaPockets = formatCompactViaPockets(asArr(meta.via_pockets));
  const viaPocketsSig = stableHash(hasViaPocketsField ? meta.via_pockets : null);

  const rsObj = asObj(meta.routing_summary);
  const hasTrackPathCells = asArr(rsObj?.tracks).some((t) => {
    const to = asObj(t);
    return Boolean(to && Array.isArray(to.path_cells) && to.path_cells.length > 0);
  });

  let receipt: OffloadReceipt | null = null;
  // Persist-before-trim: NEVER drop `path_cells` unless raw snapshot was durably persisted to YAML
  let stripPathCells = !hasTrackPathCells;
  if (hasTrackPathCells && opts?.cwd) {
    receipt = writeOffloadYaml({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      toolName,
      tag: ticket.slice(0, 8) || undefined,
      data: meta,
      originalBytes: utf8Bytes(compactJson(meta)),
    });
    if (receipt) stripPathCells = true;
  }

  const prev = ticket ? state.voxelByTicket.get(ticket) : undefined;
  // Require explicit `hasLegendField` so a response missing `legend` never emits fake `legend_removed`
  const isDelta =
    hasLegendField &&
    toolName === "eda_pcb_voxel_plan" &&
    Boolean(prev) &&
    Boolean(gridSig) &&
    prev!.gridSig === gridSig;

  if (ticket && hasLegendField) {
    if (state.voxelByTicket.size >= 16 && !state.voxelByTicket.has(ticket)) {
      const oldestKey = state.voxelByTicket.keys().next().value;
      if (oldestKey !== undefined) state.voxelByTicket.delete(oldestKey);
    }
    state.voxelByTicket.set(ticket, {
      gridSig,
      legendByRef,
      traceLegendSig,
      viaPocketsSig,
    });
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (
      k === "grid_meta" ||
      k === "symbol_guide" ||
      k === "legend" ||
      k === "trace_legend" ||
      k === "via_pockets" ||
      k === "routing_summary" ||
      k === "metrics_diff"
    ) {
      continue;
    }
    if (v !== undefined) out[k] = v;
  }

  if (meta.metrics_diff !== undefined) {
    out.metrics_diff = slimMetricsDiff(meta.metrics_diff, true);
  }

  if (isDelta && prev) {
    if (gm) {
      out.grid_meta = { unchanged: true, cell_mm: gm.cell_mm, cols: gm.cols, rows: gm.rows };
    }
    const changed: string[] = [];
    let unchangedCount = 0;
    for (const [ref, entry] of legendByRef.entries()) {
      const prevEntry = prev.legendByRef.get(ref);
      if (!prevEntry || prevEntry.hash !== entry.hash) {
        changed.push(entry.compact);
      } else {
        unchangedCount += 1;
      }
    }
    const removed: string[] = [];
    for (const ref of prev.legendByRef.keys()) {
      if (!legendByRef.has(ref)) removed.push(ref);
    }
    out.legend_delta = true;
    out.legend_changed = changed;
    if (removed.length > 0) out.legend_removed = removed;
    out.legend_unchanged_count = unchangedCount;

    if (hasTraceLegendField) {
      if (traceLegendSig === prev.traceLegendSig) {
        out.trace_legend_unchanged = true;
      } else {
        // Explicit [] when cleared from non-empty -> empty
        out.trace_legend = compactTraceLegend;
      }
    }

    if (hasViaPocketsField) {
      if (viaPocketsSig === prev.viaPocketsSig) {
        out.via_pockets_unchanged = true;
      } else {
        // Explicit [] when cleared from non-empty -> empty
        out.via_pockets = compactViaPockets;
      }
    }
  } else {
    if (meta.grid_meta !== undefined) out.grid_meta = meta.grid_meta;
    if (meta.symbol_guide !== undefined) out.symbol_guide = meta.symbol_guide;
    if (hasLegendField) {
      out.legend_format = "sym:ref L<layer> [rot] [c0..c1,r0..r1] @(cx,cy)";
      out.legend = legendEntries.map((e) => e.compact);
    }
    if (hasTraceLegendField) out.trace_legend = compactTraceLegend;
    if (hasViaPocketsField) out.via_pockets = compactViaPockets;
  }

  if (meta.routing_summary !== undefined) {
    out.routing_summary = slimRoutingSummary(meta.routing_summary, stripPathCells);
  }
  if (receipt) {
    out._offloaded = receipt;
  }

  return out;
}

/**
 * Slim `update_plan` tool result: `plan.yaml` was just written to disk, so avoid echoing the
 * entire 5-8 KB `plan` object back into context on every plan update.
 */
export function slimUpdatePlanResult(result: Record<string, unknown>): Record<string, unknown> {
  if (result.ok === false) return result;
  const plan = asObj(result.plan);
  if (!plan || typeof result.plan_yaml_path !== "string") return result;

  const tasks = asArr(plan.tasks);
  const out: Record<string, unknown> = {
    ok: true,
    plan_yaml_path: result.plan_yaml_path,
    ...(result.plan_md_path ? { plan_md_path: result.plan_md_path } : {}),
    ...(plan.project !== undefined ? { project: plan.project } : {}),
    ...(plan.version !== undefined ? { version: plan.version } : {}),
    task_count: tasks.length,
    tasks_summary: tasks.map((t) => {
      const o = asObj(t);
      if (!o) return t;
      return {
        id: o.id,
        title: o.title ?? o.name,
        status: o.status,
        ...(o.target_page ? { target_page: o.target_page } : {}),
        ...(Array.isArray(o.depends_on) && o.depends_on.length > 0 ? { depends_on: o.depends_on } : {}),
      };
    }),
  };
  if (result.warning !== undefined) out.warning = result.warning;
  if (result.warnings !== undefined) out.warnings = result.warnings;
  return out;
}
