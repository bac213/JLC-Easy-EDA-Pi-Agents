/**
 * Version-Independent EasyEDA Pro Canvas Snapshot (`eda-canvas-snapshot/v1`).
 *
 * Captures pure declarative PCB geometry (board outline, component placement,
 * tracks, vias, copper pours, and silkscreen text) in millimetres directly from
 * the connected EasyEDA Pro canvas via read-only `evalScript` inspection.
 * Future project versions can replay `native_ops[]` without relying on evolving
 * `block-commit`, `Draft`, `ROUTE3D`, or RBAC APIs.
 */

export const CANVAS_SNAPSHOT_SCHEMA = 'eda-canvas-snapshot/v1' as const;

export type NativeReplayOp =
  | {
      op: 'pcb.board_outline';
      points_mm: Array<[number, number]>;
      line_width_mm: number;
    }
  | {
      op: 'pcb.move_component';
      ref: string;
      x_mm: number;
      y_mm: number;
      rotation_deg: number;
      layer: number;
    }
  | {
      op: 'pcb.add_track';
      net: string;
      layer: number;
      width_mm: number;
      points_mm: Array<[number, number]>;
    }
  | {
      op: 'pcb.add_via';
      net: string;
      x_mm: number;
      y_mm: number;
      hole_mm: number;
      diameter_mm: number;
    }
  | {
      op: 'pcb.add_pour';
      net: string;
      layer: number;
      points_mm: Array<[number, number]>;
      fill_method: 'solid' | '90grid';
      preserve_silos: boolean;
      pour_name: string;
      priority: number;
      line_width_mm: number;
    }
  | {
      op: 'pcb.add_silk_text';
      layer: number;
      x_mm: number;
      y_mm: number;
      text: string;
      font_family: string;
      font_size_mm: number;
      line_width_mm: number;
      align_mode: number;
      rotation_deg: number;
      mirror: boolean;
      reverse: boolean;
      /** Original reverse flag before beauty normalization (EasyEDA v4.1.128 10x quirk). */
      original_reverse?: boolean;
    };

export interface CanvasSnapshotDocument {
  schema: 'eda-canvas-snapshot/v1';
  captured_at: string;
  easyeda_version: string | null;
  meta: {
    outline_count: number;
    component_move_count: number;
    track_count: number;
    via_count: number;
    pour_count: number;
    silk_text_count: number;
    component_count: number;
    reverse_texts_normalized: number;
  };
  native_ops: NativeReplayOp[];
}

export interface SnapshotBridge {
  evalScript?: <T = unknown>(code: string, args?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  runCliScript?: (script: string) => Promise<unknown>;
  execScript?: (script: string) => Promise<unknown>;
  invoke?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}

const READONLY_PCB_EXTRACT_SCRIPT = `
const milToMm = (v) => Math.round(Number(v || 0) * 0.0254 * 10000) / 10000;
const safeCall = async (fn, fallback) => {
  try { return await fn(); } catch { return fallback; }
};
const getter = (obj, names, fallback) => {
  for (const n of names) {
    if (obj && typeof obj[n] === 'function') {
      try { const v = obj[n](); if (v !== undefined && v !== null) return v; } catch {}
    }
  }
  return fallback;
};

const parsePolyPointsMm = (raw) => {
  let arr = raw;
  if (arr && !Array.isArray(arr) && typeof arr === 'object') {
    if (typeof arr.getSource === 'function') {
      try { arr = arr.getSource(); } catch {}
    } else if (Array.isArray(arr.polygon)) {
      arr = arr.polygon;
    } else if (Array.isArray(arr.source)) {
      arr = arr.source;
    }
  }
  if (!Array.isArray(arr)) return [];
  const pts = [];
  // EasyEDA polygon source formats:
  //   1) Flat [x1, y1, x2, y2, ...]
  //   2) Command ['R', x, y, w, h, ...]
  //   3) Mixed [x1, y1, 'L', x2, y2, ...]
  if (arr[0] === 'R' && arr.length >= 5) {
    const x = Number(arr[1]);
    const y = Number(arr[2]);
    const w = Number(arr[3]);
    const h = Number(arr[4]);
    if ([x, y, w, h].every(Number.isFinite)) {
      return [
        [milToMm(x), milToMm(y)],
        [milToMm(x + w), milToMm(y)],
        [milToMm(x + w), milToMm(y + h)],
        [milToMm(x), milToMm(y + h)],
      ];
    }
  }
  for (let i = 0; i < arr.length; ) {
    const tok = arr[i];
    if (typeof tok === 'string') {
      i += 1;
      continue;
    }
    const x = Number(arr[i]);
    const y = Number(arr[i + 1]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      pts.push([milToMm(x), milToMm(y)]);
      i += 2;
    } else {
      i += 1;
    }
  }
  return pts;
};

const comps = await safeCall(() => eda.pcb_PrimitiveComponent.getAll(), []);
const lines = await safeCall(() => eda.pcb_PrimitiveLine.getAll(), []);
const vias = await safeCall(() => eda.pcb_PrimitiveVia.getAll(), []);
const strs = await safeCall(() => eda.pcb_PrimitiveString.getAll(), []);
const polys = await safeCall(() => eda.pcb_PrimitivePolyline.getAll(), []);
const pours = await safeCall(() =>
  eda.pcb_PrimitivePour && typeof eda.pcb_PrimitivePour.getAll === 'function'
    ? eda.pcb_PrimitivePour.getAll()
    : [],
  [],
);

const outlines = [];
for (const p of (Array.isArray(polys) ? polys : [])) {
  const layer = Number(getter(p, ['getState_Layer'], 0));
  if (layer !== 11) continue;
  const rawPts = getter(p, ['getState_Polygon', 'getState_Line'], []);
  const pts = parsePolyPointsMm(rawPts);
  if (pts.length >= 3) {
    outlines.push({
      points_mm: pts,
      line_width_mm: milToMm(getter(p, ['getState_LineWidth'], 8)),
    });
  }
}

const components = [];
for (const c of (Array.isArray(comps) ? comps : [])) {
  const ref = String(getter(c, ['getState_Designator'], '') || '').trim();
  if (!ref) continue;
  const layerRaw = Number(getter(c, ['getState_Layer'], 1));
  components.push({
    ref,
    x_mm: milToMm(getter(c, ['getState_X'], 0)),
    y_mm: milToMm(getter(c, ['getState_Y'], 0)),
    rotation_deg: Number(getter(c, ['getState_Rotation'], 0)),
    layer: layerRaw === 2 ? 2 : 1,
  });
}

const tracks = [];
for (const l of (Array.isArray(lines) ? lines : [])) {
  const layer = Number(getter(l, ['getState_Layer'], 0));
  if (layer !== 1 && layer !== 2) continue;
  const sx = milToMm(getter(l, ['getState_StartX'], 0));
  const sy = milToMm(getter(l, ['getState_StartY'], 0));
  const ex = milToMm(getter(l, ['getState_EndX'], 0));
  const ey = milToMm(getter(l, ['getState_EndY'], 0));
  tracks.push({
    net: String(getter(l, ['getState_Net'], '') || ''),
    layer,
    width_mm: milToMm(getter(l, ['getState_LineWidth'], 10)),
    points_mm: [[sx, sy], [ex, ey]],
  });
}

const viaList = [];
for (const v of (Array.isArray(vias) ? vias : [])) {
  viaList.push({
    net: String(getter(v, ['getState_Net'], '') || ''),
    x_mm: milToMm(getter(v, ['getState_X'], 0)),
    y_mm: milToMm(getter(v, ['getState_Y'], 0)),
    hole_mm: milToMm(getter(v, ['getState_HoleDiameter'], 11.811)),
    diameter_mm: milToMm(getter(v, ['getState_Diameter'], 23.622)),
  });
}

const pourList = [];
for (const pr of (Array.isArray(pours) ? pours : [])) {
  const layer = Number(getter(pr, ['getState_Layer'], 0));
  if (layer !== 1 && layer !== 2) continue;
  const rawPoly = getter(pr, ['getState_ComplexPolygon', 'getState_Polygon'], []);
  const pts = parsePolyPointsMm(rawPoly);
  if (pts.length < 3) continue;
  const fillRaw = String(getter(pr, ['getState_FillMethod'], 'solid') || 'solid').toLowerCase();
  pourList.push({
    net: String(getter(pr, ['getState_Net'], '') || ''),
    layer,
    points_mm: pts,
    fill_method: fillRaw.includes('grid') ? '90grid' : 'solid',
    preserve_silos: Boolean(getter(pr, ['getState_PreserveSilos'], false)),
    pour_name: String(getter(pr, ['getState_PourName'], '') || ''),
    priority: Number(getter(pr, ['getState_PourPriority', 'getState_Priority'], 0)) || 0,
    line_width_mm: milToMm(getter(pr, ['getState_LineWidth'], 10)),
  });
}

const silkTexts = [];
for (const s of (Array.isArray(strs) ? strs : [])) {
  const layer = Number(getter(s, ['getState_Layer'], 0));
  if (layer !== 3 && layer !== 4) continue;
  const txt = String(getter(s, ['getState_Text'], '') || '');
  if (!txt) continue;
  silkTexts.push({
    layer,
    x_mm: milToMm(getter(s, ['getState_X'], 0)),
    y_mm: milToMm(getter(s, ['getState_Y'], 0)),
    text: txt,
    font_family: String(getter(s, ['getState_FontFamily'], 'default') || 'default'),
    font_size_mm: milToMm(getter(s, ['getState_FontSize'], 39.37)),
    line_width_mm: milToMm(getter(s, ['getState_LineWidth'], 5.905)),
    align_mode: Number(getter(s, ['getState_AlignMode'], 5)),
    rotation_deg: Number(getter(s, ['getState_Rotation'], 0)),
    mirror: Boolean(getter(s, ['getState_Mirror'], false)),
    reverse: Boolean(getter(s, ['getState_Reverse'], false)),
  });
}

return {
  ok: true,
  component_count: Array.isArray(comps) ? comps.length : 0,
  outlines,
  components,
  tracks,
  vias: viaList,
  pours: pourList,
  silkTexts,
};
`;

interface RawSnapshotPayload {
  component_count?: number;
  outlines?: Array<{ points_mm: Array<[number, number]>; line_width_mm: number }>;
  components?: Array<{ ref: string; x_mm: number; y_mm: number; rotation_deg: number; layer: number }>;
  tracks?: Array<{ net: string; layer: number; width_mm: number; points_mm: Array<[number, number]> }>;
  vias?: Array<{ net: string; x_mm: number; y_mm: number; hole_mm: number; diameter_mm: number }>;
  pours?: Array<{
    net: string;
    layer: number;
    points_mm: Array<[number, number]>;
    fill_method?: string;
    preserve_silos?: boolean;
    pour_name?: string;
    priority?: number;
    line_width_mm?: number;
  }>;
  silkTexts?: Array<{
    layer: number;
    x_mm: number;
    y_mm: number;
    text: string;
    font_family: string;
    font_size_mm: number;
    line_width_mm: number;
    align_mode: number;
    rotation_deg: number;
    mirror: boolean;
    reverse: boolean;
  }>;
}

export function normalizeRawSnapshotToDocument(
  raw: RawSnapshotPayload,
  opts: { easyedaVersion?: string | null; capturedAt?: string } = {},
): CanvasSnapshotDocument {
  const nativeOps: NativeReplayOp[] = [];
  const outlines = Array.isArray(raw.outlines) ? raw.outlines : [];
  const components = Array.isArray(raw.components) ? raw.components : [];
  const tracks = Array.isArray(raw.tracks) ? raw.tracks : [];
  const vias = Array.isArray(raw.vias) ? raw.vias : [];
  const pours = Array.isArray(raw.pours) ? raw.pours : [];
  const silkTexts = Array.isArray(raw.silkTexts) ? raw.silkTexts : [];

  // Deterministic topological order: outline -> component placement -> tracks -> vias -> pours -> silkscreen
  for (const o of outlines) {
    if (!Array.isArray(o.points_mm) || o.points_mm.length < 3) continue;
    nativeOps.push({
      op: 'pcb.board_outline',
      points_mm: o.points_mm,
      line_width_mm: Number.isFinite(o.line_width_mm) && o.line_width_mm > 0 ? o.line_width_mm : 0.2,
    });
  }

  let componentMoveCount = 0;
  for (const c of components) {
    const ref = typeof c.ref === 'string' ? c.ref.trim() : '';
    if (!ref) continue;
    componentMoveCount += 1;
    nativeOps.push({
      op: 'pcb.move_component',
      ref,
      x_mm: Number(c.x_mm) || 0,
      y_mm: Number(c.y_mm) || 0,
      rotation_deg: Number.isFinite(c.rotation_deg) ? c.rotation_deg : 0,
      layer: Number(c.layer) === 2 ? 2 : 1,
    });
  }

  for (const t of tracks) {
    if (!Array.isArray(t.points_mm) || t.points_mm.length < 2) continue;
    nativeOps.push({
      op: 'pcb.add_track',
      net: String(t.net ?? ''),
      layer: Number(t.layer) === 2 ? 2 : 1,
      width_mm: Number.isFinite(t.width_mm) && t.width_mm > 0 ? t.width_mm : 0.25,
      points_mm: t.points_mm,
    });
  }

  for (const v of vias) {
    nativeOps.push({
      op: 'pcb.add_via',
      net: String(v.net ?? ''),
      x_mm: Number(v.x_mm) || 0,
      y_mm: Number(v.y_mm) || 0,
      hole_mm: Number.isFinite(v.hole_mm) && v.hole_mm > 0 ? v.hole_mm : 0.3,
      diameter_mm: Number.isFinite(v.diameter_mm) && v.diameter_mm > 0 ? v.diameter_mm : 0.6,
    });
  }

  let pourCount = 0;
  for (const pr of pours) {
    if (!Array.isArray(pr.points_mm) || pr.points_mm.length < 3) continue;
    pourCount += 1;
    nativeOps.push({
      op: 'pcb.add_pour',
      net: String(pr.net ?? ''),
      layer: Number(pr.layer) === 2 ? 2 : 1,
      points_mm: pr.points_mm,
      fill_method: String(pr.fill_method ?? 'solid').toLowerCase().includes('grid') ? '90grid' : 'solid',
      preserve_silos: Boolean(pr.preserve_silos),
      pour_name: String(pr.pour_name ?? ''),
      priority: Number.isFinite(pr.priority) ? Number(pr.priority) : 0,
      line_width_mm: Number.isFinite(pr.line_width_mm) && Number(pr.line_width_mm) > 0 ? Number(pr.line_width_mm) : 0.254,
    });
  }

  let reverseNormalized = 0;
  for (const s of silkTexts) {
    if (!s.text) continue;
    const origRev = Boolean(s.reverse);
    if (origRev) reverseNormalized += 1;
    nativeOps.push({
      op: 'pcb.add_silk_text',
      layer: Number(s.layer) === 4 ? 4 : 3,
      x_mm: Number(s.x_mm) || 0,
      y_mm: Number(s.y_mm) || 0,
      text: String(s.text),
      font_family: String(s.font_family || 'default'),
      font_size_mm: Number.isFinite(s.font_size_mm) && s.font_size_mm > 0 ? s.font_size_mm : 1.0,
      line_width_mm: Number.isFinite(s.line_width_mm) && s.line_width_mm > 0 ? s.line_width_mm : 0.15,
      align_mode: Number.isFinite(s.align_mode) ? s.align_mode : 5,
      rotation_deg: Number.isFinite(s.rotation_deg) ? s.rotation_deg : 0,
      mirror: Boolean(s.mirror),
      reverse: false,
      ...(origRev ? { original_reverse: true } : {}),
    });
  }

  return {
    schema: CANVAS_SNAPSHOT_SCHEMA,
    captured_at: opts.capturedAt ?? new Date().toISOString(),
    easyeda_version: opts.easyedaVersion ?? null,
    meta: {
      outline_count: outlines.length,
      component_move_count: componentMoveCount,
      track_count: tracks.length,
      via_count: vias.length,
      pour_count: pourCount,
      silk_text_count: silkTexts.length,
      component_count: Number(raw.component_count ?? components.length) || 0,
      reverse_texts_normalized: reverseNormalized,
    },
    native_ops: nativeOps,
  };
}

export async function captureCanvasReplaySnapshot(
  bridge: SnapshotBridge,
  opts: { easyedaVersion?: string | null; timeoutMs?: number } = {},
): Promise<CanvasSnapshotDocument> {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30000;
  let rawRes: unknown = null;
  if (typeof bridge.evalScript === 'function') {
    rawRes = await bridge.evalScript(READONLY_PCB_EXTRACT_SCRIPT, undefined, timeoutMs);
  } else if (typeof bridge.runCliScript === 'function') {
    rawRes = await bridge.runCliScript(READONLY_PCB_EXTRACT_SCRIPT);
  } else if (typeof bridge.invoke === 'function') {
    rawRes = await bridge.invoke('cli.script', { script: READONLY_PCB_EXTRACT_SCRIPT, read_only: true });
  } else if (typeof bridge.execScript === 'function') {
    rawRes = await bridge.execScript(READONLY_PCB_EXTRACT_SCRIPT);
  } else {
    throw new Error('Bridge does not support read-only CLI script execution for replay snapshot');
  }

  const envelope = rawRes as { value?: unknown; result?: { value?: unknown } } | null;
  const payload = (envelope?.result?.value ?? envelope?.value ?? rawRes ?? {}) as RawSnapshotPayload;
  return normalizeRawSnapshotToDocument(payload, { easyedaVersion: opts.easyedaVersion });
}
