import { compactJson, utf8Bytes, writeOffloadYaml, type OffloadReceipt } from "./offload";

export interface VoxelTicketSnapshot {
  gridSig: string;
  legendByRef: Map<string, string>;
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
  const rounded = Math.round(v * 100) / 100;
  return String(rounded);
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
      const beforeKeys = new Set(beforeList.map(degradationKey));
      const afterKeys = new Set(afterList.map(degradationKey));
      const resolved = beforeList
        .filter((d) => !afterKeys.has(degradationKey(d)))
        .map((d) => String(d.summary ?? d.code ?? ""));
      const added = afterList
        .filter((d) => !beforeKeys.has(degradationKey(d)))
        .map((d) => String(d.summary ?? d.code ?? ""));

      if (resolved.length === 0 && added.length === 0) {
        out.degradations_unchanged = true;
        out.degradations_count = counts;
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
  const threshold = opts.offloadThresholdBytes ?? 4096;

  let receipt: OffloadReceipt | null = null;
  if (compactOriginalBytes > threshold && opts.cwd) {
    const anchorObj = asObj(meta.anchor);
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

  const out: Record<string, unknown> = {};
  const passthroughKeys = [
    "ok",
    "reused_live_ticket",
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

function formatCompactLegendEntry(item: unknown): { ref: string; compact: string } | null {
  const o = asObj(item);
  if (!o) return null;
  const ref = String(o.ref ?? o.symbol ?? "?");
  const sym = String(o.symbol ?? "?");
  const layer = o.layer !== undefined ? `L${o.layer}` : "";
  const cr = Array.isArray(o.col_range) ? `${o.col_range[0]}..${o.col_range[1]}` : "";
  const rr = Array.isArray(o.row_range) ? `${o.row_range[0]}..${o.row_range[1]}` : "";
  const range = cr && rr ? `[${cr},${rr}]` : "";
  const cc = Array.isArray(o.center_cell) ? `@(${o.center_cell[0]},${o.center_cell[1]})` : "";
  return {
    ref,
    compact: [ `${sym}:${ref}`, layer, range, cc ].filter(Boolean).join(" "),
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

function slimRoutingSummary(raw: unknown): unknown {
  const o = asObj(raw);
  if (!o) return raw;
  const out: Record<string, unknown> = {};
  for (const k of ["proposed_tracks", "proposed_vias", "unresolved_count", "proposed_nets", "active_hints_count"]) {
    if (o[k] !== undefined) out[k] = o[k];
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
    // Drop verbose `path_cells` coordinate arrays for routed tracks (already drawn in `layers` ASCII!)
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
  }
  return out;
}

/**
 * Track A · `eda_pcb_voxel_map` & `eda_pcb_voxel_plan` stateful write-time slimmer.
 *
 * - Always keeps full `layers` ASCII matrices verbatim (zero coordinate distortion, zero extra `read` turn!)
 * - Always compacts `legend`, `trace_legend`, `via_pockets`, and `routing_summary` (strips redundant `path_cells`
 *   for already-routed tracks that are visually rendered on the ASCII grid)
 * - On subsequent `eda_pcb_voxel_plan` calls for the same `ticket` + unchanged `grid_meta`:
 *   - Omits repeated `symbol_guide` and `grid_meta.coord_convention`
 *   - Emits `legend_changed` (only moved/rotated/new parts) + `legend_unchanged_count` instead of full 25-item `legend`
 *   - Emits `trace_legend_unchanged: true` / `via_pockets_unchanged: true` when unchanged
 * - Calling `eda_pcb_voxel_map` always emits a full compact baseline and refreshes the ticket cache.
 */
export function slimVoxelResult(
  meta: Record<string, unknown>,
  state: InteractiveSlimState,
  toolName: "eda_pcb_voxel_map" | "eda_pcb_voxel_plan",
): Record<string, unknown> {
  const ticket = typeof meta.ticket === "string" ? meta.ticket : "";
  const gm = asObj(meta.grid_meta);
  const gridSig = gm
    ? JSON.stringify([gm.cell_mm, gm.cols, gm.rows, gm.origin_mm, gm.top_y_mm])
    : "";

  const legendEntries = asArr(meta.legend)
    .map(formatCompactLegendEntry)
    .filter((x): x is { ref: string; compact: string } => x !== null);
  const legendByRef = new Map<string, string>(legendEntries.map((e) => [e.ref, e.compact]));

  const compactTraceLegend = asArr(meta.trace_legend).map(formatCompactTraceLegend);
  const traceLegendSig = JSON.stringify(compactTraceLegend);

  const compactViaPockets = formatCompactViaPockets(asArr(meta.via_pockets));
  const viaPocketsSig = JSON.stringify(compactViaPockets);

  const prev = ticket ? state.voxelByTicket.get(ticket) : undefined;
  const isDelta = toolName === "eda_pcb_voxel_plan" && Boolean(prev) && Boolean(gridSig) && prev!.gridSig === gridSig;

  if (ticket && legendByRef.size > 0) {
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
    // Diff legend against previous snapshot
    const changed: string[] = [];
    let unchangedCount = 0;
    for (const [ref, compact] of legendByRef.entries()) {
      if (prev.legendByRef.get(ref) !== compact) {
        changed.push(compact);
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

    if (traceLegendSig === prev.traceLegendSig) {
      out.trace_legend_unchanged = true;
    } else if (compactTraceLegend.length > 0) {
      out.trace_legend = compactTraceLegend;
    }

    if (viaPocketsSig === prev.viaPocketsSig) {
      out.via_pockets_unchanged = true;
    } else if (compactViaPockets.length > 0) {
      out.via_pockets = compactViaPockets;
    }
  } else {
    if (meta.grid_meta !== undefined) out.grid_meta = meta.grid_meta;
    if (meta.symbol_guide !== undefined) out.symbol_guide = meta.symbol_guide;
    if (legendEntries.length > 0) {
      out.legend_format = "sym:ref L<layer> [c0..c1,r0..r1] @(cx,cy)";
      out.legend = legendEntries.map((e) => e.compact);
    }
    if (compactTraceLegend.length > 0) out.trace_legend = compactTraceLegend;
    if (compactViaPockets.length > 0) out.via_pockets = compactViaPockets;
  }

  if (meta.routing_summary !== undefined) {
    out.routing_summary = slimRoutingSummary(meta.routing_summary);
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
