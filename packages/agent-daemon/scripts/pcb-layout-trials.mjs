// Offline, read-only hypothesis checks. Never send a patch to the editor.
// The baseline and every alternative start with the same immutable placement.
import { applyPatchToSceneInMemory, runLocalPatchDifftest } from '../dist/pcb/localDifftest.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { measureRouting } from '../dist/pcb/block-first/routingMetrics.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';

const rounded = n => Math.round(n * 10) / 10;
const sum = ns => ns.reduce((a, b) => a + b, 0);
const span = ns => Math.max(...ns) - Math.min(...ns);

// Qualify a net only when ALL of its reference terminals are present.
// Compare sorted lists instead of counts. Substituting a pin is a real mismatch.
export function matchTerminals(scene, netlist, names) {
  const actual = new Map();
  for (const part of scene.parts) for (const pin of part.pins) {
    const pins = actual.get(pin.net) ?? [];
    pins.push(part.ref + '.' + pin.number);
    actual.set(pin.net, pins);
  }
  const accepted = [], excluded = [];
  for (const net of [...new Set(names)].sort()) {
    const expected = [...(netlist[net] ?? [])].sort();
    const found = (actual.get(net) ?? []).sort();
    if (expected.length >= 2 && expected.length === new Set(expected).size &&
        JSON.stringify(expected) === JSON.stringify(found)) accepted.push(net);
    else excluded.push({ net, expected, found });
  }
  return { accepted, excluded };
}

export function pinSpans(scene) {
  const groups = new Map();
  for (const p of scene.parts) for (const pin of p.pins) {
    if (!pin.net) continue;
    const points = groups.get(pin.net) ?? [];
    points.push(pin);
    groups.set(pin.net, points);
  }
  return new Map([...groups].map(([net, pins]) => [net,
    (span(pins.map(p => p.xNm)) + span(pins.map(p => p.yNm))) / 1e6]));
}

// A group is rigid. Never optimize a chip while leaving its decoupling behind.
export function translateGroup(scene, refs, dx, dy) {
  const parts = new Map(scene.parts.map(p => [p.ref, p]));
  return refs.map(ref => {
    const p = parts.get(ref);
    if (!p) throw new Error('Missing part ' + ref);
    return { ref, xMm: p.xNm / 1e6 + dx, yMm: p.yNm / 1e6 + dy };
  });
}

export function screenPlacement(scene, moves, { nets, guards = [], frozen = [], locked = [], clearance = 0.2 }) {
  const baseline = pinSpans(scene);
  const patch = { moveParts: moves };
  const errors = moves.length
    ? validatePcbPatchOffline(scene, patch, { lockedRefs: locked, minClearanceMm: clearance }).errors : [];
  if (errors.length) return { eligible: false, errors: errors.slice(0, 4) };
  const branch = applyPatchToSceneInMemory(scene, patch);
  const trial = pinSpans(branch);
  const spanDelta = Object.fromEntries(guards.map(net => {
    if (!trial.has(net) || !baseline.has(net)) throw new Error('Guard net missing: ' + net);
    return [net, rounded(trial.get(net) - baseline.get(net))];
  }));
  const fixed = new Set(frozen);
  const violations = [
    ...moves.filter(m => fixed.has(m.ref)).map(m => 'frozen:' + m.ref),
    ...guards.filter(n => trial.get(n) > baseline.get(n) + 1e-6).map(n => 'span:' + n),
  ];
  return {
    eligible: violations.length === 0, errors: violations, spanDelta,
    hpwlMm: rounded(sum(nets.map(n => trial.get(n)))),
    moved: moves.map(m => m.ref),
  };
}

// A time budget is not an impossibility proof. A solver 'success' is not
// sufficient if a replay of the proposed copper still has open terminals.
export function classifyTrial(result) {
  if (result.error || result.budgetStopped) return 'inconclusive';
  if (result.disagreements.length) return 'model_mismatch';
  if (!result.diffOk || result.reopened.length || result.validationErrors.length) return 'rejected';
  return result.remaining ? 'partial' : 'sample_pass';
}

// Keep the incumbent when no complete, checked branch exists. The caller
// must supply a single experiment (same snapshot, stack and target list).
export function selectTrial(runs) {
  const valid = runs.filter(r => r.eligible !== false && r.status === 'sample_pass' &&
    !r.error && !r.budgetStopped && r.remaining === 0 && r.diffOk && !r.shorts &&
    !r.sealed?.length && !r.protectedHits && !r.reopened?.length && !r.disagreements?.length &&
    !r.validationErrors?.length && Number.isFinite(r.copperMm) && Number.isFinite(r.vias));
  const dominates = (a,b) => a.copperMm <= b.copperMm && a.vias <= b.vias &&
    (a.copperMm < b.copperMm || a.vias < b.vias);
  const frontier = valid.filter(b => !valid.some(a => dominates(a,b))).map(r => r.id);
  return { frontier, preferred: frontier.length === 1 ? frontier[0] : null };
}

// Compose only additive routing patches in memory. Both stages share the
// deadline and are replayed together on the original branch before scoring.
function assertAdditive(patch) {
  const unexpected = Object.entries(patch).some(([key, ops]) =>
    !['source', 'label', 'addTracks', 'addVias'].includes(key) && (Array.isArray(ops) ? ops.length : ops));
  if (unexpected) throw new Error('Only additive track and via operations can be composed');
}

export async function routeStages(scene, options, firstNets, runner = buildRoute3DPatchFromScene) {
  const firstSet = new Set(firstNets);
  const first = options.nets.filter(n => firstSet.has(n));
  const last = options.nets.filter(n => !firstSet.has(n));
  if (!first.length || !last.length || firstSet.size !== first.length) {
    throw new Error('The first stage must be a proper nonempty subset of the requested nets');
  }
  const start = Date.now();
  const a = await runner(scene, { ...options, nets: first });
  const one = { nets: first.length, remaining: a.unresolved.length, rustMs: a.durationMs };
  if (a.budgetStopped || a.fallbackTimedOut || a.unresolved.length > 0) {
    return { incomplete: true, stages: [one], reason: 'first_stage_unfinished' };
  }
  assertAdditive(a.patch);
  const ahead = applyPatchToSceneInMemory(scene, a.patch);
  const measured = measureRouting(ahead);
  if (first.some(n => measured.open.has(n))) {
    return { incomplete: true, stages: [one], reason: 'first_stage_model_mismatch' };
  }
  const checks = runLocalPatchDifftest({
    scene, patch: a.patch, unresolvedNets: [], netWidthsMm: a.netWidthsMm, netClearancesMm: a.netClearancesMm,
    defaultClearanceMm: options.clearance_mm, allowViaEscape: options.layers.length > 1,
  });
  if (!checks.ok) return {
    incomplete: true, stages: [one], reason: 'first_stage_conflict',
    shorts: checks.d1NewShorts.length, conflicts: checks.d1NewShorts.slice(0,5),
    protectedHits: checks.d3ProtectedViolations.length,
    sealed: checks.d2SelfSealing.map(d => [d.offendingNet, d.sealedNet, d.padKey]),
  };
  const remaining = options.timeout_ms - (Date.now() - start);
  if (remaining < 1800) return { incomplete: true, stages: [one], reason: 'insufficient_budget' };
  const b = await runner(ahead, { ...options, nets: last, timeout_ms: remaining });
  assertAdditive(b.patch);
  return {
    ...b,
    stages: [one, { nets: last.length, remaining: b.unresolved.length, rustMs: b.durationMs }],
    patch: {
      addTracks: [...(a.patch.addTracks ?? []), ...(b.patch.addTracks ?? [])],
      addVias: [...(a.patch.addVias ?? []), ...(b.patch.addVias ?? [])],
    },
    netWidthsMm: { ...a.netWidthsMm, ...b.netWidthsMm },
    netClearancesMm: { ...a.netClearancesMm, ...b.netClearancesMm },
    durationMs: a.durationMs + b.durationMs,
  };
}

export async function trial(scene, moves, config, runner = buildRoute3DPatchFromScene) {
  const { nets, layers, timeoutMs, guardExits = true, maskUnknown = true } = config;
  if (scene.tracks?.length || scene.vias?.length || scene.pours?.length) {
    throw new Error('This experiment requires a pre-routing snapshot, without existing copper.');
  }
  if (!nets.length || !layers.length || !Number.isInteger(timeoutMs) || timeoutMs < 1800) {
    throw new Error('An explicit nonempty scope and timeout >= 1800 ms are required.');
  }
  const branch = applyPatchToSceneInMemory(scene, { moveParts: moves });
  // Missing pads have unknown shape. Keep all layers out of those body boxes
  // in the conservative run, including when the corresponding parts moved.
  if (maskUnknown) {
    branch.obstacles = [...branch.obstacles, ...branch.parts.filter(p => !p.pins.length).map(p => ({
      id: 'unknown:' + p.ref, type: 'BoardVoid', layer: 12, net: '', bounds: p.bounds,
    }))];
  }
  const initial = measureRouting(branch);
  const targets = [...new Set(nets)].sort();
  const total = sum(targets.map(n => initial.open.get(n) ?? 0));
  if (!total || targets.some(n => !initial.open.has(n))) throw new Error('No initial connection for a target net.');
  const start = Date.now();
  let routed;
  try {
    const options = {
      nets: targets, layers, timeout_ms: timeoutMs, track_width_mm: 0.15, clearance_mm: 0.15,
      priority_nets: config.priority ?? [],
      via_hole_mm: 0.30, via_diameter_mm: 0.50, allow_fine_pitch_neck_down: false,
      probe_mode: true, protect_unrouted_escapes: guardExits, incremental: true, corner_style: 'none',
    };
    routed = config.firstNets
      ? await routeStages(branch, options, config.firstNets, runner)
      : await runner(branch, options);
    if (routed.incomplete) return {
      status: routed.reason === 'first_stage_model_mismatch' ? 'model_mismatch'
        : routed.reason === 'first_stage_conflict' ? 'rejected' : 'inconclusive',
      total, elapsedMs: Date.now() - start, ...routed,
    };
  } catch (e) {
    return { status: 'inconclusive', total, elapsedMs: Date.now() - start, error: String(e).slice(0, 180) };
  }
  const after = measureRouting(applyPatchToSceneInMemory(branch, routed.patch));
  const solverOpen = new Map();
  for (const u of routed.unresolved) solverOpen.set(u.net, (solverOpen.get(u.net) ?? 0) + 1);
  const disagreements = targets.filter(n => (solverOpen.get(n) ?? 0) !== (after.open.get(n) ?? 0));
  const diff = runLocalPatchDifftest({
    scene: branch, patch: routed.patch, unresolvedNets: routed.unresolved,
    netClearancesMm: routed.netClearancesMm, netWidthsMm: routed.netWidthsMm,
    defaultClearanceMm: 0.15, allowViaEscape: layers.length > 1,
  });
  const validation = validatePcbPatchOffline(branch, routed.patch, { minClearanceMm: 0.15 });
  const reopened = [...after.open].filter(([n, count]) => count > (initial.open.get(n) ?? 0)).map(([n]) => n);
  const details = {
    total, remaining: sum(targets.map(n => after.open.get(n) ?? 0)),
    open: targets.filter(n => after.open.has(n)), solverRemaining: routed.unresolved.length,
    disagreements, reopened, gridMm: routed.effectiveGridMm,
    beforeAll: initial.metrics.non_gnd, afterAll: after.metrics.non_gnd,
    copperMm: after.metrics.length_mm, vias: after.metrics.vias,
    budgetStopped: Boolean(routed.budgetStopped || routed.fallbackTimedOut),
    diffOk: diff.ok, shorts: diff.d1NewShorts.length, protectedHits: diff.d3ProtectedViolations.length,
    sealed: diff.d2SelfSealing.map(d => [d.offendingNet, d.sealedNet, d.padKey]),
    warnings: diff.d2Warnings?.length ?? 0, validationErrors: validation.errors.slice(0, 4),
    stages: routed.stages, rustMs: routed.durationMs, elapsedMs: Date.now() - start,
  };
  const status = classifyTrial(details);
  if (status === 'sample_pass') config.onPass?.(routed);
  return { status, ...details };
}
