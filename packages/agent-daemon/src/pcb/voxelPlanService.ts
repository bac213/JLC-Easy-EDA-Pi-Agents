import type { PreviewCopperSegment3D, PreviewCopperVia3D } from './copperPreview3D.js';
import type { PlacementRescueDecision } from './congestionRescue.js';
import type { Edit } from './placementEdit.js';
import type {
  CoarseVoxelMapOutput,
  CopperVerificationV1Output,
  RouteHint3DInput,
} from './rustCoreBridge.js';

export interface GridPartMoveInput {
  ref: string;
  col?: number;
  row?: number;
  dcol?: number;
  drow?: number;
  turn?: 90 | 180 | 270;
}

export interface GridRouteHintInput {
  kind: 'corridor' | 'via' | 'keepout';
  net?: string;
  layer?: number;
  col?: number;
  row?: number;
  cells?: Array<[number, number]>;
  rect?: [number, number, number, number];
  allow_net?: string;
}

function layerLabel(layerId: number): string {
  if (layerId === 1) return 'L1(Top)';
  if (layerId === 2) return 'L2(Bottom)';
  if (layerId >= 15 && layerId <= 44) return `L${layerId}(Inner${layerId - 14})`;
  return `L${layerId}`;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Convert world nm coordinates into coarse `[col, row]` cell indices. */
export function worldNmToCell(
  cmap: CoarseVoxelMapOutput,
  xNm: number,
  yNm: number,
): [number, number] {
  const c = Math.max(0, Math.min(cmap.cols - 1, Math.floor((xNm - cmap.originXNm) / cmap.cellNm)));
  const r = Math.max(0, Math.min(cmap.rows - 1, Math.floor((cmap.topYNm - yNm) / cmap.cellNm)));
  return [c, r];
}

/**
 * Build a 2-line column ruler + row-numbered ASCII grid.
 * When `traceSymbolToNet` is provided, appends inline real-net annotations (`| +=ADC_Q+, 1=$2N45`)
 * at the right end of any row containing wires, preserving 100% column alignment while making
 * every named net (Q+, Q-, L0_SCL...) immediately legible by real name!
 */
export function renderAsciiLayerGrid(
  rows: string[],
  cols: number,
  traceSymbolToNet?: Map<string, string>,
): string {
  const tens =
    '    ' +
    Array.from({ length: cols }, (_, c) => (c >= 10 && c % 5 === 0 ? String(Math.floor(c / 10)) : ' ')).join('');
  const ones = '    ' + Array.from({ length: cols }, (_, c) => String(c % 10)).join('');
  const body = rows.map((line, r) => {
    let suffix = '';
    if (traceSymbolToNet && traceSymbolToNet.size > 0) {
      const seen = new Set<string>();
      const tags: string[] = [];
      for (const ch of line) {
        if (seen.has(ch)) continue;
        const net = traceSymbolToNet.get(ch);
        if (!net) continue;
        seen.add(ch);
        tags.push(`${ch}=${net}`);
      }
      if (tags.length > 0) {
        suffix = `  | ${tags.join(', ')}`;
      }
    }
    return `${String(r).padStart(2, '0')}  ${line}${suffix}`;
  });
  return [tens, ones, ...body].join('\n');
}

export function formatVoxelMapForLlm(
  cmap: CoarseVoxelMapOutput,
  routing: {
    proposedTracks: number;
    proposedVias: number;
    unresolved: Array<{ conn: string; net: string; reason: string }>;
    proposedNets: string[];
    activeHintsCount: number;
    segments?: ReadonlyArray<PreviewCopperSegment3D>;
    vias?: ReadonlyArray<PreviewCopperVia3D>;
    verification?: CopperVerificationV1Output;
    rescueGate?: PlacementRescueDecision;
  },
) {
  const traceLegend = cmap.traceLegend ?? [];
  const symByNet = new Map<string, string>();
  const netBySym = new Map<string, string>();
  for (const tl of traceLegend) {
    symByNet.set(tl.net, tl.symbol);
    if (tl.symbol !== '=' && !netBySym.has(tl.symbol)) {
      netBySym.set(tl.symbol, tl.net);
    }
  }

  // Deduplicate consecutive identical coarse cells along a segment path
  const toCellPath = (pts: ReadonlyArray<{ xNm: number; yNm: number }>): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    for (const p of pts) {
      const cell = worldNmToCell(cmap, p.xNm, p.yNm);
      const prev = out[out.length - 1];
      if (!prev || prev[0] !== cell[0] || prev[1] !== cell[1]) {
        out.push(cell);
      }
    }
    return out;
  };

  const tracks = (routing.segments ?? [])
    .filter((s) => s.status === 'proposed' || s.status === 'preserved')
    .map((s) => {
      const symbol = symByNet.get(s.net) ?? '=';
      return {
        symbol,
        net: s.net,
        display_label: s.net.startsWith('$') ? `${symbol}(${s.net})` : s.net,
        status: s.status === 'proposed' ? ('proposed' as const) : ('existing' as const),
        layer: s.layerId ?? (s.layer === 'bottom' ? 2 : 1),
        from: s.fromPin ? `${s.fromRef}.${s.fromPin}` : s.fromRef,
        ...(s.toRef ? { to: s.toPin ? `${s.toRef}.${s.toPin}` : s.toRef } : {}),
        path_cells: toCellPath(s.points),
      };
    });

  const vias = (routing.vias ?? []).map((v) => {
    const [col, row] = worldNmToCell(cmap, v.xNm, v.yNm);
    return {
      net: v.net,
      symbol: symByNet.get(v.net) ?? 'o',
      col,
      row,
      from_layer: v.fromLayer,
      to_layer: v.toLayer,
    };
  });

  return {
    grid_meta: {
      cell_mm: round2(cmap.cellNm / 1e6),
      cols: cmap.cols,
      rows: cmap.rows,
      origin_mm: [round2(cmap.originXNm / 1e6), round2(cmap.originYNm / 1e6)],
      top_y_mm: round2(cmap.topYNm / 1e6),
      coord_convention:
        'col 0=左(-X), col增大=向右(+X); row 0=画布最上方(+Y), row增大=向下(-Y)。dcol=+2表示向右移2格，drow=-2表示向上移2格。',
    },
    symbol_guide:
      '@=主IC, A..Z/a..z=外围器件, 1..9=$自动网络导线, +|-|~|*|%...=命名网络导线(行尾直接标出真实网络名), o=过孔, !=未连通/受阻线路, #=板边/禁布/固定障碍, v=全层可打孔空位, .=本层空闲',
    legend: cmap.legend.map((l) => ({
      symbol: l.symbol,
      ref: l.ref,
      layer: l.layer,
      col_range: [l.col0, l.col1],
      row_range: [l.row0, l.row1],
      center_cell: [Math.round((l.col0 + l.col1) / 2), Math.round((l.row0 + l.row1) / 2)],
    })),
    trace_legend: traceLegend.map((tl) => ({
      symbol: tl.symbol,
      net: tl.net,
      display_label: tl.net.startsWith('$') ? `${tl.symbol}(${tl.net})` : tl.net,
      source: tl.source,
      layers: tl.layers,
    })),
    via_pockets: cmap.viaPockets.map((v) => ({ col: v.col, row: v.row })),
    layers: cmap.layerGrids.map((lg) => ({
      layer_id: lg.layerId,
      label: layerLabel(lg.layerId),
      ascii: renderAsciiLayerGrid(lg.rows, cmap.cols, netBySym),
    })),
    routing_summary: {
      proposed_tracks: routing.proposedTracks,
      proposed_vias: routing.proposedVias,
      unresolved_count: routing.unresolved.length,
      proposed_nets: routing.proposedNets,
      ...(routing.unresolved.length ? { unresolved_items: routing.unresolved } : {}),
      ...(tracks.length ? { tracks } : {}),
      ...(vias.length ? { vias } : {}),
      active_hints_count: routing.activeHintsCount,
      ...(routing.verification
        ? {
            verification: {
              complete: routing.verification.complete,
              spacing_pass: routing.verification.spacingPass,
              conflicts: routing.verification.conflicts,
              conflicts_lower_bound: routing.verification.conflictsLowerBound,
              expected_edges: routing.verification.expectedEdges,
              connected_edges: routing.verification.connectedEdges,
              ...(routing.verification.stopReason
                ? { stop_reason: routing.verification.stopReason }
                : {}),
            },
          }
        : {}),
      ...(routing.rescueGate
        ? {
            rescue_gate: {
              state: routing.rescueGate.state,
              reason: routing.rescueGate.reason,
              hotspots: routing.rescueGate.hotspots.slice(0, 5).map((h) => ({
                layer: h.layer,
                center_mm: [round2(h.centroidNm.xNm / 1e6), round2(h.centroidNm.yNm / 1e6)],
                peak_overflow: h.peakOverflow,
                peak_history: h.peakHistory,
                cell_count: h.cellCount,
              })),
              nudge_proposals: routing.rescueGate.nudgeProposals.slice(0, 5).map((n) => ({
                ref: n.ref,
                dx_mm: round2(n.dxNm / 1e6),
                dy_mm: round2(n.dyNm / 1e6),
                reason: n.reason,
              })),
              guide_actions: routing.rescueGate.guideActions.slice(0, 5),
            },
          }
        : {}),
    },
  };
}

/** Convert discrete cell `[col, row]` center to world nanometers. */
export function cellCenterToWorldNm(
  cmap: CoarseVoxelMapOutput,
  col: number,
  row: number,
): { xNm: number; yNm: number } {
  const c = Math.max(0, Math.min(cmap.cols - 1, Math.round(col)));
  const r = Math.max(0, Math.min(cmap.rows - 1, Math.round(row)));
  return {
    xNm: Math.round(cmap.originXNm + (c + 0.5) * cmap.cellNm),
    yNm: Math.round(cmap.topYNm - (r + 0.5) * cmap.cellNm),
  };
}

/** Convert inclusive coarse cell rect `[c0, r0, c1, r1]` into world BoundsNm. */
export function cellRectToBoundsNm(
  cmap: CoarseVoxelMapOutput,
  rect: [number, number, number, number],
): { minXNm: number; minYNm: number; maxXNm: number; maxYNm: number } {
  const c0 = Math.max(0, Math.min(cmap.cols - 1, Math.round(Math.min(rect[0], rect[2]))));
  const c1 = Math.max(0, Math.min(cmap.cols - 1, Math.round(Math.max(rect[0], rect[2]))));
  const r0 = Math.max(0, Math.min(cmap.rows - 1, Math.round(Math.min(rect[1], rect[3]))));
  const r1 = Math.max(0, Math.min(cmap.rows - 1, Math.round(Math.max(rect[1], rect[3]))));
  return {
    minXNm: Math.round(cmap.originXNm + c0 * cmap.cellNm),
    maxXNm: Math.round(cmap.originXNm + (c1 + 1) * cmap.cellNm),
    minYNm: Math.round(cmap.topYNm - (r1 + 1) * cmap.cellNm),
    maxYNm: Math.round(cmap.topYNm - r0 * cmap.cellNm),
  };
}

/**
 * Translate discrete LLM grid part moves into a single `Edit` (or `batch` Edit) suitable
 * for `simulateTicketEdit` / non-Klotski staging.
 */
export function translateGridPartMoves(
  cmap: CoarseVoxelMapOutput,
  moves: GridPartMoveInput[],
  partCentersByRef: Map<string, { xNm: number; yNm: number }>,
): Edit | null {
  const edits: Array<Extract<Edit, { kind: 'move' | 'rotate' }>> = [];
  for (const m of moves) {
    const ref = typeof m.ref === 'string' ? m.ref.trim() : '';
    if (!ref) continue;
    let rightMm = 0;
    let upMm = 0;
    if (typeof m.dcol === 'number' || typeof m.drow === 'number') {
      const dc = Number.isFinite(m.dcol) ? m.dcol! : 0;
      const dr = Number.isFinite(m.drow) ? m.drow! : 0;
      rightMm = round2((dc * cmap.cellNm) / 1e6);
      upMm = round2((-dr * cmap.cellNm) / 1e6);
    } else if (typeof m.col === 'number' && typeof m.row === 'number') {
      const cur = partCentersByRef.get(ref.toUpperCase());
      if (!cur) continue;
      const target = cellCenterToWorldNm(cmap, m.col, m.row);
      rightMm = round2((target.xNm - cur.xNm) / 1e6);
      upMm = round2((target.yNm - cur.yNm) / 1e6);
    }
    const turn = m.turn === 90 || m.turn === 180 || m.turn === 270 ? m.turn : undefined;
    if (Math.abs(rightMm) < 0.01 && Math.abs(upMm) < 0.01) {
      if (turn) edits.push({ kind: 'rotate', ref, turn });
    } else {
      edits.push({ kind: 'move', ref, rightMm, upMm, ...(turn ? { turn } : {}) });
    }
  }
  if (!edits.length) return null;
  if (edits.length === 1) return edits[0];
  return { kind: 'batch', edits };
}

/**
 * Translate discrete LLM 3D grid routing hints (`corridor`, `via`, `keepout`) into
 * nanometer `RouteHint3DInput[]` for Rust `ROUTE3D`.
 */
export function translateGridRouteHints(
  cmap: CoarseVoxelMapOutput,
  rawHints: GridRouteHintInput[],
): RouteHint3DInput[] {
  const out: RouteHint3DInput[] = [];
  for (const h of rawHints) {
    if (!h || typeof h !== 'object') continue;
    if (h.kind === 'via') {
      const net = typeof h.net === 'string' ? h.net.trim() : '';
      if (!net || typeof h.col !== 'number' || typeof h.row !== 'number') continue;
      const pt = cellCenterToWorldNm(cmap, h.col, h.row);
      out.push({ kind: 'via', net, xNm: pt.xNm, yNm: pt.yNm });
    } else if (h.kind === 'corridor') {
      const net = typeof h.net === 'string' ? h.net.trim() : '';
      if (!net) continue;
      const layer = typeof h.layer === 'number' && Number.isSafeInteger(h.layer) ? h.layer : 1;
      if (Array.isArray(h.rect) && h.rect.length === 4) {
        out.push({
          kind: 'corridor',
          net,
          layer,
          bounds: cellRectToBoundsNm(cmap, h.rect),
        });
      }
      if (Array.isArray(h.cells)) {
        for (const pair of h.cells) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const c = Number(pair[0]);
          const r = Number(pair[1]);
          if (!Number.isFinite(c) || !Number.isFinite(r)) continue;
          out.push({
            kind: 'corridor',
            net,
            layer,
            bounds: cellRectToBoundsNm(cmap, [c, r, c, r]),
          });
        }
      }
    } else if (h.kind === 'keepout') {
      const layer = typeof h.layer === 'number' && Number.isSafeInteger(h.layer) ? h.layer : 0;
      const allowNet = typeof h.allow_net === 'string' ? h.allow_net.trim() : '';
      if (Array.isArray(h.rect) && h.rect.length === 4) {
        out.push({
          kind: 'keepout',
          layer,
          bounds: cellRectToBoundsNm(cmap, h.rect),
          ...(allowNet ? { allowNet } : {}),
        });
      } else if (Array.isArray(h.cells)) {
        for (const pair of h.cells) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const c = Number(pair[0]);
          const r = Number(pair[1]);
          if (!Number.isFinite(c) || !Number.isFinite(r)) continue;
          out.push({
            kind: 'keepout',
            layer,
            bounds: cellRectToBoundsNm(cmap, [c, r, c, r]),
            ...(allowNet ? { allowNet } : {}),
          });
        }
      }
    }
  }
  return out;
}
