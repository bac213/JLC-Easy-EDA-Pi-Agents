import type { Edit } from './placementEdit.js';
import type { CoarseVoxelMapOutput, RouteHint3DInput } from './rustCoreBridge.js';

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

/** Build a 2-line column ruler + row-numbered ASCII grid so LLMs never miscount coordinates. */
export function renderAsciiLayerGrid(rows: string[], cols: number): string {
  const tens = '    ' + Array.from({ length: cols }, (_, c) => (c >= 10 && c % 5 === 0 ? String(Math.floor(c / 10)) : ' ')).join('');
  const ones = '    ' + Array.from({ length: cols }, (_, c) => String(c % 10)).join('');
  const body = rows.map((line, r) => `${String(r).padStart(2, '0')}  ${line}`);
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
  },
) {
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
      '@=主IC, A..Z/a..z=可移动外围件, ==铜线, o=过孔, !=未连通/受阻线路, #=板边/禁布/固定障碍, v=全层可打孔空位, .=本层空闲',
    legend: cmap.legend.map((l) => ({
      symbol: l.symbol,
      ref: l.ref,
      layer: l.layer,
      col_range: [l.col0, l.col1],
      row_range: [l.row0, l.row1],
      center_cell: [Math.round((l.col0 + l.col1) / 2), Math.round((l.row0 + l.row1) / 2)],
    })),
    via_pockets: cmap.viaPockets.map((v) => ({ col: v.col, row: v.row })),
    layers: cmap.layerGrids.map((lg) => ({
      layer_id: lg.layerId,
      label: layerLabel(lg.layerId),
      ascii: renderAsciiLayerGrid(lg.rows, cmap.cols),
    })),
    routing_summary: {
      proposed_tracks: routing.proposedTracks,
      proposed_vias: routing.proposedVias,
      unresolved_count: routing.unresolved.length,
      proposed_nets: routing.proposedNets,
      ...(routing.unresolved.length ? { unresolved_items: routing.unresolved } : {}),
      active_hints_count: routing.activeHintsCount,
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
