/**
 * Cross-Version Declarative Canvas Replay Compiler & Executor (`eda-canvas-replay/v2`).
 *
 * Solves every replay failure inherent in raw HTTP audit logs (`replay-plan.json`):
 *   1. Self-contained `preflight`: schematic pages, inline `circuit.yaml`, winning
 *      `block-sandbox` overrides, inline `pcb-constraints.yaml`, and timeout defaults.
 *   2. Symbolic references (zero stale project-local IDs):
 *      - Anonymous nets (`$1N87`, `$2N29`) become `nets_policy: "live_non_gnd"` (resolved from live pads).
 *      - Stale `delete_text_ids` / `rect_ids` are dropped on the `beauty` track.
 *      - `use_reverse_bars: true` is normalized to `false` on the `beauty` track (avoids EasyEDA v4.1.128 10x yellow box).
 *   3. Dual tracks in one bundle:
 *      - `beauty`: clean linear shot list for timelapse / GIF / demos (0 dead-ends, 0 probes, 0 undos).
 *      - `director`: preserves real mistakes, breakers, compactions, undos & recovery beats + media refs.
 *   4. Declarative `camera` hints on every shot (`pre` tab switch + region/fit zoom BEFORE drawing starts,
 *      `post` re-frame AFTER drawing expands bounds).
 *   5. True cross-version `native_ir` execution mode: when `operations/canvas-snapshot.json`
 *      (`eda-canvas-snapshot/v1`) is present in the bundle, replays pure EasyEDA Pro geometry ops
 *      without depending on internal `agent-daemon` `block-commit`, `Draft`, `ROUTE3D`, or RBAC versions.
 */

import fs from 'node:fs';
import path from 'node:path';

export const CANVAS_REPLAY_SCHEMA = 'eda-canvas-replay/v2';
export const CANVAS_SNAPSHOT_SCHEMA = 'eda-canvas-snapshot/v1';
export const REPLAY_EXECUTOR_MIN_VERSION = '1.0.0';

const ANON_NET_RE = /^\$\d*N\d+$/i;

function safeJson(entries, p) {
  const buf = entries.get(p);
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function safeJsonl(entries, p) {
  const buf = entries.get(p);
  if (!buf) return [];
  const out = [];
  for (const line of buf.toString('utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed line
    }
  }
  return out;
}

function safeText(entries, p) {
  const buf = entries.get(p);
  return buf ? buf.toString('utf8') : null;
}

function mmToMil(mm) {
  return mm / 0.0254;
}

function extractModuleTargetPages(planYamlText) {
  const map = new Map();
  if (!planYamlText) return map;
  let currentId = null;
  for (const rawLine of planYamlText.split(/\r?\n/)) {
    const idMatch = rawLine.match(/^\s*-\s*id:\s*["']?([^"'\s#]+)["']?/);
    if (idMatch) {
      currentId = idMatch[1];
      continue;
    }
    const pageMatch = rawLine.match(/^\s*target_page:\s*["']?([^"'#\r\n]+?)["']?\s*$/);
    if (pageMatch && currentId) {
      map.set(currentId, pageMatch[1].trim());
    }
  }
  return map;
}

function extractPagesFromSteps(steps, modulePageMap) {
  const seen = new Set();
  const pages = [];
  const addPage = (name) => {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    pages.push({ name: clean });
  };

  for (const s of steps) {
    if (String(s.endpoint || '').startsWith('/api/eda/sch/') && typeof s.body?.target_page === 'string') {
      addPage(s.body.target_page);
    }
  }
  for (const pg of modulePageMap.values()) addPage(pg);
  return pages;
}

function extractModulesFromWorkspace(entries, modulePageMap) {
  const modules = [];
  for (const key of [...entries.keys()].sort()) {
    const m = key.match(/^workspace\/\.eda-agent\/modules\/([^/]+)\/circuit\.yaml$/);
    if (!m) continue;
    const moduleId = m[1];
    const yamlText = safeText(entries, key);
    if (!yamlText) continue;
    modules.push({
      module_id: moduleId,
      target_page: modulePageMap.get(moduleId) || null,
      circuit_yaml: yamlText,
    });
  }
  return modules;
}

/**
 * Extract the winning `block-sandbox` overrides applied before each `block-commit`,
 * checking BOTH `ops-ledger.jsonl` (new runs) AND `sessions/*.jsonl` (legacy v1 bundles).
 */
function extractSandboxOverrides(entries, planSteps) {
  const commitMeta = new Map(); // `${page}::${block_id}` -> { target_page, block_id, refs, work }
  const sessionToPage = new Map();

  for (const s of planSteps) {
    if (s.endpoint === '/api/eda/sch/block-commit' && s.body && typeof s.body === 'object') {
      const page = typeof s.body.target_page === 'string' ? s.body.target_page.trim() : '';
      const blockId = Number(s.body.block_id);
      if (page && Number.isFinite(blockId)) {
        const key = `${page}::${blockId}`;
        commitMeta.set(key, {
          target_page: page,
          block_id: blockId,
          refs: Array.isArray(s.body.refs) ? s.body.refs : [],
          work: Array.isArray(s.body.work) ? s.body.work : [],
          session_id: s.session_id || null,
        });
        if (s.session_id) sessionToPage.set(s.session_id, page);
      }
    }
  }

  const winningByKey = new Map();

  // 1) Prefer ops-ledger.jsonl entries if present (authoritative daemon record)
  const ledger = safeJsonl(entries, 'operations/ops-ledger.jsonl');
  for (const e of ledger) {
    if (e.endpoint !== '/api/eda/sch/block-sandbox' || !e.ok || !e.request || typeof e.request !== 'object') {
      continue;
    }
    const req = e.request;
    const page = typeof req.target_page === 'string' ? req.target_page.trim() : '';
    const blockId = Number(req.block_id);
    if (!page || !Number.isFinite(blockId)) continue;
    const hasOverride =
      (Array.isArray(req.components) && req.components.length > 0) ||
      (Array.isArray(req.wire_paths) && req.wire_paths.length > 0) ||
      (Array.isArray(req.flag_overrides) && req.flag_overrides.length > 0);
    if (!hasOverride) continue;
    const key = `${page}::${blockId}`;
    winningByKey.set(key, {
      target_page: page,
      block_id: blockId,
      refs: Array.isArray(req.refs) ? req.refs : commitMeta.get(key)?.refs || [],
      work: Array.isArray(req.work) ? req.work : commitMeta.get(key)?.work || [],
      ...(Array.isArray(req.components) && req.components.length ? { components: req.components } : {}),
      ...(Array.isArray(req.wire_paths) && req.wire_paths.length ? { wire_paths: req.wire_paths } : {}),
      ...(Array.isArray(req.flag_overrides) && req.flag_overrides.length ? { flag_overrides: req.flag_overrides } : {}),
      source: 'ops_ledger',
    });
  }

  // 2) Legacy v1 fallback: scan session transcripts for eda_sch_place(block_action="sandbox")
  for (const entPath of [...entries.keys()].sort()) {
    if (!/^sessions\/.+\.jsonl$/.test(entPath)) continue;
    const guessedPage =
      [...sessionToPage.entries()].find(([sid]) => entPath.includes(sid))?.[1] ?? null;
    const events = safeJsonl(entries, entPath);
    for (const ev of events) {
      const content = ev?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type !== 'toolCall' || block?.name !== 'eda_sch_place') continue;
        const args = block.arguments;
        if (!args || args.block_action !== 'sandbox') continue;
        const blockId = Number(args.block_id);
        if (!Number.isFinite(blockId)) continue;
        const page = (typeof args.target_page === 'string' && args.target_page.trim()) || guessedPage;
        if (!page) continue;
        const key = `${page}::${blockId}`;
        if (winningByKey.has(key) && winningByKey.get(key).source === 'ops_ledger') continue;
        const hasOverride =
          (Array.isArray(args.components) && args.components.length > 0) ||
          (Array.isArray(args.wire_paths) && args.wire_paths.length > 0) ||
          (Array.isArray(args.flag_overrides) && args.flag_overrides.length > 0);
        if (!hasOverride) continue;
        const meta = commitMeta.get(key);
        winningByKey.set(key, {
          target_page: page,
          block_id: blockId,
          refs: meta?.refs || [],
          work: meta?.work || [],
          ...(Array.isArray(args.components) && args.components.length ? { components: args.components } : {}),
          ...(Array.isArray(args.wire_paths) && args.wire_paths.length ? { wire_paths: args.wire_paths } : {}),
          ...(Array.isArray(args.flag_overrides) && args.flag_overrides.length ? { flag_overrides: args.flag_overrides } : {}),
          source: 'session_transcript',
        });
      }
    }
  }

  return [...winningByKey.values()];
}

function isCanvasToolStep(step) {
  if (step.kind !== 'mutate' || !step.replayable) return false;
  const ep = String(step.endpoint || '');
  if (
    ep.startsWith('/api/eda/sch/block-commit') ||
    ep.startsWith('/api/eda/sch/place') ||
    ep.startsWith('/api/eda/sch/connect') ||
    ep.startsWith('/api/eda/sch/edit') ||
    ep.startsWith('/api/eda/sch/tidy') ||
    ep.startsWith('/api/eda/pcb/board-outline') ||
    ep.startsWith('/api/eda/pcb/patch') ||
    ep.startsWith('/api/eda/pcb/apply')
  ) {
    return true;
  }
  if (ep === '/api/eda/pcb/tools/run') {
    const body = step.body && typeof step.body === 'object' ? step.body : null;
    if (!body) return true;
    if (body.read_only === true) return false;
    const toolId = typeof body.tool_id === 'string' ? body.tool_id : typeof body.tool === 'string' ? body.tool : '';
    if (toolId) {
      return !/^(inspect\.|probe\.|diag\.|check\.|stats\.|export\.)/i.test(toolId);
    }
    const script = typeof body.script === 'string' ? body.script : '';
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

function buildCameraHint(step) {
  const ep = String(step.endpoint || '');
  const body = step.body && typeof step.body === 'object' ? step.body : null;
  if (ep.startsWith('/api/eda/sch/')) {
    const page = typeof body?.target_page === 'string' && body.target_page.trim() ? body.target_page.trim() : null;
    return { doc: page || '$CURRENT_SCH', doc_type: 'sch', phase: 'both', mode: 'fit_all' };
  }
  if (ep === '/api/eda/pcb/board-outline' && Number.isFinite(Number(body?.width_mm)) && Number.isFinite(Number(body?.height_mm))) {
    const ox = Number(body.origin_x_mm ?? 0);
    const oy = Number(body.origin_y_mm ?? 0);
    const w = Number(body.width_mm);
    const h = Number(body.height_mm);
    return {
      doc: '$PCB',
      doc_type: 'pcb',
      phase: 'both',
      mode: 'region_mil',
      box_mil: {
        left: mmToMil(ox - 4),
        right: mmToMil(ox + w + 4),
        top: mmToMil(oy + h + 4),
        bottom: mmToMil(oy - 4),
      },
    };
  }
  return { doc: '$PCB', doc_type: 'pcb', phase: 'both', mode: 'fit_all' };
}

function sanitizeBeautyBody(step) {
  const ep = String(step.endpoint || '');
  const raw = step.body && typeof step.body === 'object' ? structuredClone(step.body) : {};
  const meta = {};

  if (ep === '/api/eda/pcb/tools/run') {
    const toolId = typeof raw.tool_id === 'string' ? raw.tool_id : '';
    const params = raw.params && typeof raw.params === 'object' ? raw.params : null;

    if (toolId === 'route.rust_3d' && params && Array.isArray(params.nets) && params.nets.some((n) => ANON_NET_RE.test(String(n)))) {
      meta.nets_policy = 'live_non_gnd';
      delete params.nets;
    }
    if (toolId === 'silk.auto_annotations' && params && params.use_reverse_bars === true) {
      params.use_reverse_bars = false;
      meta.normalized = [...(meta.normalized || []), 'use_reverse_bars=false'];
    }
    if (toolId === 'silk.annotate' && params && Array.isArray(params.delete_text_ids)) {
      delete params.delete_text_ids;
      meta.normalized = [...(meta.normalized || []), 'dropped_stale_delete_text_ids'];
    }
    if (toolId === 'route.rust_3d' || toolId === 'pour.gnd_plane' || toolId === 'via.stitch_gnd') {
      raw.apply = true;
    }
    // Strip hardcoded workspace `cwd` — executor binds current target workspace
    if ('cwd' in raw) delete raw.cwd;
    return { body: raw, meta };
  }

  if ('cwd' in raw) delete raw.cwd;
  return { body: raw, meta };
}

function buildBeautyTrackFromSteps(planSteps) {
  const shots = [];
  const seenRouteFullBoard = new Set();

  for (let i = 0; i < planSteps.length; i++) {
    const s = planSteps[i];
    if (!isCanvasToolStep(s)) continue;
    // Skip failed dead-ends, undos, and stale project-local deletes in the clean beauty track
    if (s.expected_ok === false) continue;
    const ep = String(s.endpoint || '');
    const b = s.body && typeof s.body === 'object' ? s.body : null;

    if (ep === '/api/eda/sch/edit' && (b?.action === 'delete' || b?.action === 'modify')) continue;
    if (ep === '/api/eda/sch/tidy') continue;
    if (ep === '/api/eda/pcb/patch' && b?.action === 'undo') continue;
    if (ep === '/api/eda/pcb/tools/run') {
      const toolId = typeof b?.tool_id === 'string' ? b.tool_id : '';
      // Drop scripts referencing old workspace pcb-staged files
      const script = typeof b?.script === 'string' ? b.script : '';
      if (script && /pcb-staged[\\/]+stg_/i.test(script)) continue;
      // Drop ripup calls on stale anonymous nets
      if (toolId === 'route.ripup_nets') {
        const nets = Array.isArray(b?.params?.nets) ? b.params.nets : [];
        if (nets.length > 0 && nets.every((n) => ANON_NET_RE.test(String(n)))) continue;
      }
      // Drop no-op silk.annotate if deleting stale IDs left nothing else
      if (toolId === 'silk.annotate') {
        const p = b?.params && typeof b.params === 'object' ? b.params : {};
        const hasAction =
          (Array.isArray(p.move_designators) && p.move_designators.length > 0) ||
          (Array.isArray(p.add_texts) && p.add_texts.length > 0) ||
          (Array.isArray(p.add_fills) && p.add_fills.length > 0) ||
          (Array.isArray(p.add_polylines) && p.add_polylines.length > 0);
        if (!hasAction) continue;
      }
    }

    const { body, meta } = sanitizeBeautyBody(s);

    // Deduplicate redundant full-board live_non_gnd route.rust_3d calls after the first successful one
    if (meta.nets_policy === 'live_non_gnd') {
      const sig = `${body.tool_id}:${JSON.stringify(body.params?.layers || [1, 2])}`;
      if (seenRouteFullBoard.has(sig)) continue;
      seenRouteFullBoard.add(sig);
    }

    const label =
      ep === '/api/eda/pcb/tools/run' && typeof body?.tool_id === 'string'
        ? `PCB ${body.tool_id}`
        : ep === '/api/eda/sch/block-commit'
          ? `SCH ${body?.target_page || ''} #${body?.block_id ?? ''}`.trim()
          : ep.replace('/api/eda/', '');

    shots.push({
      shot: shots.length + 1,
      origin_step: s.step ?? i + 1,
      role: s.role || 'general',
      kind: 'tool_compat',
      method: String(s.method || 'POST').toUpperCase(),
      endpoint: ep,
      label,
      body,
      ...(meta.nets_policy ? { nets_policy: meta.nets_policy } : {}),
      ...(meta.normalized ? { normalized: meta.normalized } : {}),
      camera: buildCameraHint(s),
    });
  }

  return shots;
}

function buildDirectorTrackFromSteps(planSteps, timeline) {
  const drama = [];
  for (const ev of timeline) {
    const isDrama =
      ev.kind === 'cot_circuit_breaker' ||
      ev.kind === 'compaction' ||
      ((ev.kind === 'tool_result' || ev.kind === 'daemon_op') && Boolean(ev.isError));
    if (!isDrama) continue;
    drama.push({
      shot: drama.length + 1,
      seq: ev.seq ?? null,
      ts: ev.ts || null,
      role: ev.role || 'general',
      kind: ev.kind,
      is_error: Boolean(ev.isError),
      title: ev.kind === 'cot_circuit_breaker'
        ? '思考熔断'
        : ev.kind === 'compaction'
          ? '上下文压缩'
          : `${ev.toolName || ev.endpoint || 'op'} 报错`,
      detail: String(ev.resultPreview || ev.text || '')
        .replace(/[A-Za-z]:[\\/][^'"\s]*[\\/]workspaces[\\/][0-9a-f]{24,}[\\/]?/gi, '<workspace>/')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160),
      media_ref: Array.isArray(ev.mediaRefs) && ev.mediaRefs[0] ? ev.mediaRefs[0] : null,
    });
  }

  const ops = planSteps
    .filter((s) => isCanvasToolStep(s))
    .map((s, i) => ({
      shot: i + 1,
      origin_step: s.step ?? i + 1,
      role: s.role || 'general',
      endpoint: s.endpoint,
      expected_ok: typeof s.expected_ok === 'boolean' ? s.expected_ok : null,
      camera: buildCameraHint(s),
    }));

  return { ops, drama };
}

/**
 * Compile a pure, self-contained `eda-canvas-replay/v2` document from any audit bundle ZIP entries.
 */
export function compileCanvasReplayV2FromEntries(entries, verification = {}) {
  const manifest = safeJson(entries, 'manifest.json') || {};
  const plan = safeJson(entries, 'operations/replay-plan.json') || { steps: [] };
  const timeline = safeJsonl(entries, 'timeline.jsonl');
  const snapshot = safeJson(entries, 'operations/canvas-snapshot.json');
  const planSteps = Array.isArray(plan.steps) ? plan.steps : [];

  const planYamlText = safeText(entries, 'workspace/.eda-agent/plan.yaml');
  const pcbConstraintsYaml = safeText(entries, 'workspace/.eda-agent/pcb-constraints.yaml');
  const modulePageMap = extractModuleTargetPages(planYamlText);
  const pages = extractPagesFromSteps(planSteps, modulePageMap);
  const modules = extractModulesFromWorkspace(entries, modulePageMap);
  const sandboxOverrides = extractSandboxOverrides(entries, planSteps);

  const hasNativeSnapshot =
    snapshot &&
    snapshot.schema === CANVAS_SNAPSHOT_SCHEMA &&
    Array.isArray(snapshot.native_ops) &&
    snapshot.native_ops.length > 0;

  const beautyShots = buildBeautyTrackFromSteps(planSteps);
  const director = buildDirectorTrackFromSteps(planSteps, timeline);

  return {
    schema: CANVAS_REPLAY_SCHEMA,
    generated_at: new Date().toISOString(),
    bundle_id: verification.bundle_id || manifest.bundle_id || null,
    project: {
      name: manifest.project?.name || 'EDA Project',
      domain: manifest.project?.domain || 'mixed',
    },
    version_contract: {
      producer_version: manifest.environment?.pinion_version || null,
      git_commit: manifest.environment?.git_commit || null,
      easyeda_version: snapshot?.easyeda_version || null,
      min_executor_version: REPLAY_EXECUTOR_MIN_VERSION,
      execution_mode: hasNativeSnapshot ? 'native_ir' : 'tool_compat',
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
      unit: 'mil',
    },
    tracks: {
      beauty: hasNativeSnapshot ? snapshot.native_ops : beautyShots,
      beauty_tool_compat: beautyShots,
      director,
    },
    ...(hasNativeSnapshot ? { snapshot_meta: snapshot.meta || {} } : {}),
  };
}

/**
 * Execute a `v2` `native_ir` op list directly via EasyEDA Pro `cli_script`
 * — 100% independent of `agent-daemon` `block-commit`, `Draft`, `ROUTE3D`, or RBAC changes.
 */
function buildNativeOpScript(op) {
  const payload = JSON.stringify(op);
  return `
const op = ${payload};
const mmToMil = (mm) => mm / 0.0254;
if (op.op === 'pcb.board_outline') {
  const pts = op.points_mm || [];
  if (!eda.pcb_PrimitivePolyline || typeof eda.pcb_PrimitivePolyline.create !== 'function') {
    return { ok: false, error: 'pcb_PrimitivePolyline.create unavailable', op: op.op };
  }
  if (pts.length >= 3) {
    const poly = pts.flatMap(([x, y]) => [mmToMil(x), mmToMil(y)]);
    await eda.pcb_PrimitivePolyline.create('', 11, poly, mmToMil(op.line_width_mm || 0.2), true);
  }
  return { ok: true, op: op.op };
}
if (op.op === 'pcb.move_component') {
  if (!eda.pcb_PrimitiveComponent || typeof eda.pcb_PrimitiveComponent.getAll !== 'function' || typeof eda.pcb_PrimitiveComponent.modify !== 'function') {
    return { ok: false, error: 'pcb_PrimitiveComponent API unavailable', op: op.op };
  }
  const comps = await eda.pcb_PrimitiveComponent.getAll();
  const target = (Array.isArray(comps) ? comps : []).find(
    (c) => c && typeof c.getState_Designator === 'function' && c.getState_Designator() === op.ref,
  );
  if (!target) {
    return { ok: false, error: 'component not found: ' + op.ref, op: op.op };
  }
  const id = target.getState_PrimitiveId();
  await eda.pcb_PrimitiveComponent.modify(id, {
    x: mmToMil(op.x_mm),
    y: mmToMil(op.y_mm),
    rotation: op.rotation_deg || 0,
    layer: op.layer === 2 ? 2 : 1,
  });
  return { ok: true, op: op.op, ref: op.ref };
}
if (op.op === 'pcb.add_track') {
  const pts = op.points_mm || [];
  if (!eda.pcb_PrimitiveLine || typeof eda.pcb_PrimitiveLine.create !== 'function') {
    return { ok: false, error: 'pcb_PrimitiveLine.create unavailable', op: op.op };
  }
  if (pts.length >= 2) {
    for (let i = 0; i < pts.length - 1; i++) {
      await eda.pcb_PrimitiveLine.create(
        op.net || '',
        op.layer || 1,
        mmToMil(pts[i][0]),
        mmToMil(pts[i][1]),
        mmToMil(pts[i + 1][0]),
        mmToMil(pts[i + 1][1]),
        mmToMil(op.width_mm || 0.25),
        false,
      );
    }
  }
  return { ok: true, op: op.op };
}
if (op.op === 'pcb.add_via') {
  if (!eda.pcb_PrimitiveVia || typeof eda.pcb_PrimitiveVia.create !== 'function') {
    return { ok: false, error: 'pcb_PrimitiveVia.create unavailable', op: op.op };
  }
  await eda.pcb_PrimitiveVia.create(
    op.net || '',
    mmToMil(op.x_mm),
    mmToMil(op.y_mm),
    mmToMil(op.hole_mm || 0.3),
    mmToMil(op.diameter_mm || 0.6),
  );
  return { ok: true, op: op.op };
}
if (op.op === 'pcb.add_pour') {
  const pts = op.points_mm || [];
  if (!eda.pcb_PrimitivePour || typeof eda.pcb_PrimitivePour.create !== 'function' || !eda.pcb_MathPolygon || typeof eda.pcb_MathPolygon.createPolygon !== 'function') {
    return { ok: false, error: 'pcb_PrimitivePour.create or pcb_MathPolygon.createPolygon unavailable', op: op.op };
  }
  if (pts.length >= 3) {
    const src = pts.flatMap(([x, y], i) => (i === 0 ? [mmToMil(x), mmToMil(y)] : ['L', mmToMil(x), mmToMil(y)]));
    const poly = await eda.pcb_MathPolygon.createPolygon(src);
    await eda.pcb_PrimitivePour.create(
      op.net || '',
      op.layer === 2 ? 2 : 1,
      poly,
      op.fill_method === '90grid' ? '90grid' : 'solid',
      Boolean(op.preserve_silos),
      String(op.pour_name || ''),
      Number(op.priority || 0),
      mmToMil(op.line_width_mm || 0.254),
      false,
    );
  }
  return { ok: true, op: op.op };
}
if (op.op === 'pcb.add_silk_text') {
  if (!eda.pcb_PrimitiveString || typeof eda.pcb_PrimitiveString.create !== 'function') {
    return { ok: false, error: 'pcb_PrimitiveString.create unavailable', op: op.op };
  }
  await eda.pcb_PrimitiveString.create(
    op.layer || 3,
    mmToMil(op.x_mm),
    mmToMil(op.y_mm),
    String(op.text || ''),
    op.font_family || 'default',
    mmToMil(op.font_size_mm || 1.0),
    mmToMil(op.line_width_mm || 0.15),
    op.align_mode ?? 5,
    op.rotation_deg || 0,
    Boolean(op.mirror),
    false, // force reverse=false to prevent EasyEDA v4.1.128 10x yellow box
  );
  return { ok: true, op: op.op };
}
return { ok: false, skipped: true, error: 'unsupported native op: ' + op.op, op: op.op };
`;
}

function parseCircuitYamlMinimal(yamlText) {
  if (typeof Bun !== 'undefined' && Bun.YAML?.parse) {
    const cy = Bun.YAML.parse(yamlText) || {};
    const rawComps = Array.isArray(cy.components) ? cy.components : Array.isArray(cy.parts) ? cy.parts : [];
    const components = rawComps.map((c) => ({
      ref: c.ref,
      lcsc: c.lcsc || c.lcsc_id,
      value: c.value,
      package: c.package || c.footprint,
      ...(c.eda_device_uuid ? { eda_device_uuid: c.eda_device_uuid } : {}),
      ...(c.eda_library_uuid ? { eda_library_uuid: c.eda_library_uuid } : {}),
      ...(c.dnp ? { dnp: true } : {}),
    }));
    const rawNets = cy.nets || {};
    const draft_nets = Array.isArray(rawNets)
      ? rawNets.map((n) => ({ name: n.name, pins: n.pins || [] }))
      : Object.entries(rawNets).map(([name, val]) => ({
          name,
          pins: Array.isArray(val) ? val : val?.pins || [],
        }));
    return { components, draft_nets };
  }
  return { components: [], draft_nets: [] };
}

/**
 * Execute a compiled `eda-canvas-replay/v2` script cleanly against a live EasyEDA daemon.
 */
export async function runCanvasReplayV2(replayV2, options = {}) {
  const daemonUrl = String(options.daemon || 'http://127.0.0.1:49620').replace(/\/+$/, '');
  const controlSecret = String(options.controlSecret ?? process.env.EDA_CONTROL_SECRET ?? '').trim();
  const targetCwd = options.targetCwd || undefined;
  const delayMs = Math.max(0, Number(options.delayMs ?? 0) || 0);
  const errorHoldMs = Math.max(0, Number(options.errorHoldMs ?? 0) || 0);
  const timeoutMs = Math.max(
    1000,
    Number(options.timeoutMs ?? replayV2?.preflight?.recommended_timeout_ms ?? 180000),
  );
  const followCamera = options.followCamera !== false;
  const track = options.track === 'director' ? 'director' : 'beauty';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const sleepImpl =
    typeof options.sleepImpl === 'function'
      ? options.sleepImpl
      : (ms) => new Promise((r) => setTimeout(r, ms));
  const onStep = typeof options.onStep === 'function' ? options.onStep : null;

  if (!controlSecret) {
    return {
      ok: false,
      exit_code: 1,
      error: 'Live v2 replay requires --control-secret or EDA_CONTROL_SECRET',
    };
  }

  const tokenCache = new Map();
  const runId = Math.random().toString(36).slice(2, 8);
  const getToken = async (role) => {
    if (tokenCache.has(role)) return tokenCache.get(role);
    const res = await fetchImpl(`${daemonUrl}/api/agent/identity/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-eda-control-secret': controlSecret },
      body: JSON.stringify({
        sessionId: `replay-v2-${runId}-${role}`,
        role,
        ...(targetCwd ? { cwd: targetCwd } : {}),
      }),
    });
    const j = await res.json();
    const tok = j?.identityToken || j?.token;
    if (!tok) throw new Error(`Failed to register ${role} identity token`);
    tokenCache.set(role, tok);
    return tok;
  };

  const callJson = async (role, endpoint, body, customTimeoutMs = timeoutMs) => {
    const tok = await getToken(role);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), customTimeoutMs);
    try {
      const res = await fetchImpl(`${daemonUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-eda-identity-token': tok },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // non-json
      }
      return { status: res.status, httpOk: res.ok, json, rawText: text };
    } finally {
      clearTimeout(timer);
    }
  };

  const runCamera = async (camera) => {
    if (!followCamera || !camera) return;
    const isSch = camera.doc_type === 'sch';
    const docJson = JSON.stringify(isSch && camera.doc && camera.doc !== '$CURRENT_SCH' ? camera.doc : null);
    const wantPcb = camera.doc_type === 'pcb';
    const boxJson = JSON.stringify(camera.mode === 'region_mil' ? camera.box_mil || null : null);
    const script = `
const ctrl = eda.dmt_EditorControl;
const sel = eda.dmt_SelectControl;
const targetPage = ${docJson};
const wantPcb = ${wantPcb ? 'true' : 'false'};
const zoomBox = ${boxJson};
let targetUuid = null;
if (targetPage && eda.dmt_Schematic && typeof eda.dmt_Schematic.getAllSchematicPagesInfo === 'function') {
  const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo().catch(() => []);
  const hit = Array.isArray(pages) ? pages.find((p) => p && (p.name === targetPage || p.pageName === targetPage)) : null;
  if (hit && hit.uuid) targetUuid = hit.uuid;
} else if (wantPcb && eda.dmt_Pcb && typeof eda.dmt_Pcb.getAllPcbsInfo === 'function') {
  const cur0 = sel && sel.getCurrentDocumentInfo ? await sel.getCurrentDocumentInfo().catch(() => null) : null;
  if (!cur0 || Number(cur0.documentType) !== 3) {
    const pcbs = await eda.dmt_Pcb.getAllPcbsInfo().catch(() => []);
    if (Array.isArray(pcbs) && pcbs[0] && pcbs[0].uuid) targetUuid = pcbs[0].uuid;
  }
}
if (targetUuid && ctrl && typeof ctrl.openDocument === 'function') {
  const cur0 = sel && sel.getCurrentDocumentInfo ? await sel.getCurrentDocumentInfo().catch(() => null) : null;
  if (!cur0 || cur0.uuid !== targetUuid) {
    const openRes = await ctrl.openDocument(targetUuid).catch(() => undefined);
    if (typeof openRes === 'string' && openRes.trim() && typeof ctrl.activateDocument === 'function') {
      await ctrl.activateDocument(openRes.trim()).catch(() => {});
    }
    if (typeof ctrl.waitForDocumentReady === 'function') {
      await ctrl.waitForDocumentReady(targetUuid, 6000).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 180));
  }
}
const cur = sel && sel.getCurrentDocumentInfo ? await sel.getCurrentDocumentInfo().catch(() => null) : null;
const tabId = cur && cur.tabId ? cur.tabId : undefined;
if (ctrl) {
  if (zoomBox && typeof ctrl.zoomToRegion === 'function') {
    await ctrl.zoomToRegion(zoomBox.left, zoomBox.right, zoomBox.top, zoomBox.bottom, tabId).catch(() =>
      ctrl.zoomToAllPrimitives ? ctrl.zoomToAllPrimitives(tabId).catch(() => {}) : undefined,
    );
  } else if (typeof ctrl.zoomToAllPrimitives === 'function') {
    await ctrl.zoomToAllPrimitives(tabId).catch(() => ctrl.zoomToAllPrimitives().catch(() => {}));
  }
}
return { ok: true };
`;
    await callJson('pcb_floorplan', '/api/eda/pcb/tools/run', { mode: 'cli_script', read_only: true, script }, 15000).catch(() => {});
  };

  // Preflight: stage workspace files + pages + Draft preview caches + winning sandbox overrides
  const preflightResults = { pages: 0, modules_primed: 0, sandbox_applied: 0 };
  if (targetCwd) {
    fs.mkdirSync(path.join(targetCwd, '.eda-agent'), { recursive: true });
    if (replayV2.preflight?.pcb_constraints_yaml) {
      fs.writeFileSync(path.join(targetCwd, '.eda-agent', 'pcb-constraints.yaml'), replayV2.preflight.pcb_constraints_yaml, 'utf8');
    }
    for (const mod of replayV2.preflight?.modules || []) {
      const modDir = path.join(targetCwd, '.eda-agent', 'modules', mod.module_id);
      fs.mkdirSync(modDir, { recursive: true });
      fs.writeFileSync(path.join(modDir, 'circuit.yaml'), mod.circuit_yaml, 'utf8');
    }
  }

  const executionMode =
    track === 'beauty' && replayV2.version_contract?.execution_mode === 'native_ir' && !options.forceToolCompat
      ? 'native_ir'
      : 'tool_compat';

  if (executionMode === 'tool_compat') {
    for (const pg of replayV2.preflight?.pages || []) {
      await callJson('orchestrator', '/api/eda/sch/ensure-page', { target_page: pg.name }, 30000);
      preflightResults.pages += 1;
    }
    for (const mod of replayV2.preflight?.modules || []) {
      if (!mod.target_page) continue;
      const { components, draft_nets } = parseCircuitYamlMinimal(mod.circuit_yaml);
      if (components.length === 0) continue;
      const pr = await callJson('script', '/api/eda/sch/place', {
        role: 'script',
        target_page: mod.target_page,
        preview_only: true,
        use_draft_prior: true,
        components,
        draft_nets,
      });
      if (pr.json?.ok) preflightResults.modules_primed += 1;
    }
    for (const sb of replayV2.preflight?.sandbox_overrides || []) {
      const sr = await callJson('script', '/api/eda/sch/block-sandbox', {
        role: 'script',
        target_page: sb.target_page,
        block_id: sb.block_id,
        refs: sb.refs,
        work: sb.work,
        ...(sb.components ? { components: sb.components } : {}),
        ...(sb.wire_paths ? { wire_paths: sb.wire_paths } : {}),
        ...(sb.flag_overrides ? { flag_overrides: sb.flag_overrides } : {}),
      });
      if (sr.json?.ok) preflightResults.sandbox_applied += 1;
    }
  }

  const shotList =
    executionMode === 'native_ir'
      ? replayV2.tracks?.beauty || []
      : replayV2.tracks?.beauty_tool_compat || replayV2.tracks?.beauty || [];

  const results = [];
  let matched = 0;
  let failed = 0;
  let lastNativeOpKind = null;
  const eventsOut = options.eventsOut || undefined;
  const writeEvent = (ev) => {
    if (!eventsOut) return;
    fs.mkdirSync(path.dirname(path.resolve(eventsOut)), { recursive: true });
    fs.appendFileSync(eventsOut, JSON.stringify(ev) + '\n', 'utf8');
  };

  for (let i = 0; i < shotList.length; i++) {
    const shot = shotList[i];
    const opKind = executionMode === 'native_ir' ? shot.op || 'unknown' : null;
    const isNativePhaseChange = executionMode === 'native_ir' && opKind !== lastNativeOpKind;
    if (executionMode === 'native_ir') {
      if (isNativePhaseChange) {
        await runCamera({ doc: '$PCB', doc_type: 'pcb', phase: 'pre', mode: 'fit_all' });
        lastNativeOpKind = opKind;
      }
    } else {
      await runCamera(shot.camera);
    }

    const t0 = Date.now();
    let res;
    try {
      if (executionMode === 'native_ir') {
        res = await callJson('pcb_floorplan', '/api/eda/pcb/tools/run', {
          mode: 'cli_script',
          read_only: false,
          script: buildNativeOpScript(shot),
        });
      } else {
        const body = structuredClone(shot.body || {});
        if (targetCwd) body.cwd = targetCwd;
        if (shot.nets_policy === 'live_non_gnd' && body.tool_id === 'route.rust_3d') {
          const padRes = await callJson('pcb_floorplan', '/api/eda/pcb/tools/run', {
            mode: 'cli_script',
            read_only: true,
            script: `
              const pads = await eda.pcb_PrimitivePad.getAll().catch(() => []);
              const set = new Set();
              for (const p of (Array.isArray(pads) ? pads : [])) {
                const n = typeof p.getState_Net === 'function' ? p.getState_Net() : null;
                if (n && typeof n === 'string' && n.trim()) set.add(n.trim());
              }
              return { ok: true, nets: Array.from(set) };
            `,
          }, 15000);
          const liveNonGnd = (padRes.json?.result?.value?.nets || []).filter((n) => n && n !== 'GND');
          body.params = { ...(body.params || {}), nets: liveNonGnd };
        }
        res = await callJson(shot.role || 'general', shot.endpoint, body);
      }
      const innerVal = res.json?.result?.value;
      const innerOk =
        executionMode === 'native_ir' && innerVal && typeof innerVal === 'object' && typeof innerVal.ok === 'boolean'
          ? innerVal.ok
          : true;
      const outerOk = typeof res.json?.ok === 'boolean' ? res.json.ok : res.httpOk;
      const ok = outerOk && innerOk;
      if (ok) matched += 1;
      else failed += 1;
      const errMsg = !innerOk && innerVal?.error ? innerVal.error : res.json?.error || res.rawText?.slice(0, 200);
      const rec = {
        shot: shot.shot ?? i + 1,
        label: shot.label || shot.op || shot.endpoint,
        ok,
        status: res.status,
        duration_ms: Date.now() - t0,
        ...(ok ? {} : { error: errMsg }),
      };
      results.push(rec);
      writeEvent({ ts: new Date().toISOString(), mode: 'live', track, execution_mode: executionMode, ...rec });
      if (onStep) onStep(rec, i + 1, shotList.length);
    } catch (err) {
      failed += 1;
      const rec = {
        shot: shot.shot ?? i + 1,
        label: shot.label || shot.op || shot.endpoint,
        ok: false,
        duration_ms: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
      results.push(rec);
      writeEvent({ ts: new Date().toISOString(), mode: 'live', track, execution_mode: executionMode, ...rec });
      if (onStep) onStep(rec, i + 1, shotList.length);
    }

    if (executionMode === 'native_ir') {
      const nextKind = i + 1 < shotList.length ? shotList[i + 1]?.op || 'unknown' : null;
      if (nextKind !== opKind) {
        await runCamera({ doc: '$PCB', doc_type: 'pcb', phase: 'post', mode: 'fit_all' });
      }
    } else {
      await runCamera(shot.camera);
    }
    const lastRec = results[results.length - 1];
    const waitMs = delayMs + (!lastRec?.ok ? errorHoldMs : 0);
    if (i < shotList.length - 1 && waitMs > 0) {
      await sleepImpl(waitMs);
    }
  }

  return {
    ok: failed === 0,
    exit_code: failed === 0 ? 0 : 2,
    mode: 'live',
    schema: CANVAS_REPLAY_SCHEMA,
    bundle_id: replayV2.bundle_id ?? null,
    execution_mode: executionMode,
    track,
    preflight: preflightResults,
    summary: { total: shotList.length, matched, failed },
    results,
  };
}
