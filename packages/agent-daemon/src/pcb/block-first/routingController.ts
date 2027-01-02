import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveEffectiveDesignRules } from '../designRules.js';
import { isGndNetName } from '../localStageService.js';
import type { ModuleBlock } from '../moduleBlock.js';
import { readPcbReviewContract } from '../pcbReviewContract.js';
import { auditSceneIcStreetDensity } from '../blockSynthesizer.js';
import { computeSinglePartEscapeHints, type ComputeSinglePartEscapeHintsOptions } from '../localDifftest.js';
import type { Scene } from '../scene.js';
import {
  observeLiveEndpointDrift,
  readEngineeringLedger,
  summarizeIntraBlockDebt,
} from './engineeringLedger.js';
import {
  boardProgress, digest, layoutOptions, measureRouting, routingStamp, type RoutingCandidate,
} from './routingMetrics.js';

type Outcome = 'preview' | 'snapshot' | 'official' | 'applied' | 'rejected' | 'no_patch' | 'failed' | 'deferred';
type Sample = { non_gnd: number; stamp: string; round: number; checkpoint_id?: string };
type Entry = Sample & {
  tool: string; outcome: Outcome; before: number; at: string; candidate?: number; open: string[]; request?: string;
};
type Official = {
  stamp: string; at: string; round: number; total: number; gnd: number; non_gnd: number;
  revision: number; drc_errors: number; passed: boolean; top_errors: Array<[string, number]>;
  open: Array<[string, number]>;
};
type History = {
  round: number; stalled: number; recent: Entry[]; best?: Sample;
  official?: Official; best_official?: Official;
};

function nextStrategy(
  remaining: number, checked: Official | undefined, stalled: number, deferred: boolean,
  layout: ReturnType<typeof layoutOptions> | undefined, tracks: number,
) {
  if (checked?.top_errors.some(([type]) => /track error|via size|线宽|过孔尺寸/i.test(type))) {
    return 'fix_design_rules';
  }
  if (remaining === 0) {
    if (!checked) return 'verify_official';
    if (checked.gnd) return 'close_ground';
    if (checked.drc_errors || !checked.passed) return 'fix_drc';
    return 'request_review';
  }
  if (stalled >= 6) return layout?.resize_proposal ? 'compare_board_sizes' : 'repack_modules';
  if (stalled >= 3 || deferred || (layout?.tight_gaps && !tracks)) return 'compare_layouts';
  return stalled >= 2 ? 'joint_reroute' : 'route';
}

function historyFile(workspaceDir: string | undefined, scene: Scene) {
  if (!workspaceDir || !scene.target?.project || !scene.target.pcb) return;
  // An ECO changes the optimization problem. Tab changes and daemon restarts do not.
  const nets = scene.parts.flatMap(p => p.pins.map(pin => JSON.stringify([p.ref, pin.number, pin.net]))).sort();
  const key = digest([scene.target.project, scene.target.pcb, nets]);
  return path.join(workspaceDir, '.eda-agent', 'routing-history', key + '.json');
}

function readHistory(file?: string): History {
  if (file && fs.existsSync(file)) {
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as History;
    if (!Number.isInteger(state.round) || !Number.isInteger(state.stalled) || !Array.isArray(state.recent)) {
      throw new Error('invalid routing history');
    }
    return state;
  }
  return { round: 0, stalled: 0, recent: [] };
}

function saveHistory(file: string, history: History) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(history), 'utf8');
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function officialSample(data: Record<string, unknown>, stamp: string, round: number, revision: number): Official | undefined {
  const drc = data.drcSummary as Record<string, unknown> | undefined;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  if (data.complete !== true || drc?.complete !== true || !count(data.unroutedCount) ||
      !count(drc.errorCount) || !data.byNet || typeof data.byNet !== 'object') return;
  let gnd = 0;
  let total = 0;
  const open: Official['open'] = [];
  for (const [net, n] of Object.entries(data.byNet)) {
    if (!count(n)) return;
    total += n;
    if (isGndNetName(net)) gnd += n;
    else if (n > 0) open.push([net, n]);
  }
  if (total !== data.unroutedCount) return;
  return {
    stamp, at: new Date().toISOString(), revision, round, total, gnd, non_gnd: total - gnd,
    open: open.sort((a, b) => b[1] - a[1]).slice(0, 6),
    drc_errors: drc.errorCount, passed: drc.passed === true,
    top_errors: Object.entries((drc.byType ?? {}) as Record<string, number>)
      .filter(([, n]) => count(n) && n > 0).sort((a, b) => b[1] - a[1]).slice(0, 5),
  };
}

export function isRoutingTool(tool: string) {
  return /^(route|via|pour|place)\./.test(tool);
}

function stableRec(o: unknown): unknown {
  if (Array.isArray(o)) return o.map(stableRec);
  if (o && typeof o === 'object') {
    return Object.fromEntries(
      Object.entries(o as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stableRec(v)]),
    );
  }
  return o;
}

// Avoid burning a third solver budget on the same request and board. Changing
// the inputs, live copper, constraints or target allows a new trial.
export function routingRequest(scene: Scene, workspaceDir: string | undefined, tool: string,
  params: Record<string, unknown>, constraints: unknown) {
  if (!['route.rust_3d', 'route.joint_reroute', 'place.rework_region'].includes(tool)) return;
  const effRules = resolveEffectiveDesignRules(scene, undefined, workspaceDir);
  const id = digest([tool, stableRec(params), stableRec(constraints), effRules.rulesDigest,
    readPcbReviewContract(workspaceDir).copper_revision]);
  try {
    const last = readHistory(historyFile(workspaceDir, scene)).recent.slice(-2);
    if (last.length === 2 && last.every(r => r.request === id && r.outcome !== 'applied') &&
        last[0].stamp === last[1].stamp && last[1].stamp === routingStamp(scene)) return { id, defer: true };
  } catch {
    // A missing or damaged history is not proof of a repeated request.
  }
  return { id, defer: false };
}

/** Reject in memory. Checkpoints are inclusive undo operations and may cover unrelated user edits. */
export function rejectRoutingCandidate(
  tool: string, candidate: RoutingCandidate, workspaceDir?: string, allowRipup = false,
) {
  if (tool === 'route.ripup_nets' && allowRipup) return;
  if (candidate.diff.delta > 0) {
    return '整板非地未通估算 ' + candidate.diff.before + ' → ' + candidate.diff.after +
      '，已放弃候选，实板未写入。请将拆线与恢复合并为 route.joint_reroute 或联合移件重布。';
  }
  if (!candidate.diff.after || candidate.diff.delta < 0 ||
      !['route.joint_reroute', 'route.rust_3d', 'place.rework_region', 'route.ripup_nets'].includes(tool)) return;
  const stamp = routingStamp(candidate.after.scene);
  if (stamp === routingStamp(candidate.before.scene)) return '候选与当前整板相同，已跳过重复写入，请更换方案。';
  try {
    const history = readHistory(historyFile(workspaceDir, candidate.before.scene));
    if (history.recent.some(r => r.stamp === stamp)) {
      return '候选回到近期已出现的整板状态且未减少未通数，实板未写入。请扩大返工范围或比较模块拓扑。';
    }
  } catch {
    // Report unavailable history in the receipt. The independent regression check still applies.
  }
}

type Observation = {
  scene: Scene; workspaceDir?: string; tool: string; outcome: Outcome; candidate?: RoutingCandidate;
  lockedRefs: () => string[]; blocks: () => ModuleBlock[]; checkpoint?: string; official?: Record<string, unknown>;
  request?: string; protection?: () => ComputeSinglePartEscapeHintsOptions;
};

// These are independent trial poses for place.rework_region, not a combined patch.
function moveTrials(scene: Scene, refs: string[], input: Observation) {
  if (!refs.length) return [];
  try {
    const hints = computeSinglePartEscapeHints(scene, {
      ...input.protection?.(), lockedRefs: input.lockedRefs(), refs, limit: 3,
    });
    return hints.flatMap(hint => {
      const pocket = hint.pockets.find(p => p.distToOriginMm >= 0.5);
      return pocket ? [{
        ref: hint.ref, x_mm: pocket.xMm, y_mm: pocket.yMm, rotation_deg: pocket.angleDeg,
      }] : [];
    });
  } catch {
    return [];
  }
}

function summarize(input: Observation) {
  const { scene, workspaceDir, tool, outcome, candidate } = input;
  const before = candidate?.before ?? measureRouting(scene);
  const applied = outcome === 'applied' && !!candidate;
  const current = applied ? candidate.after : before;
  const stamp = routingStamp(current.scene);
  const beforeStamp = applied ? routingStamp(scene) : stamp;
  const file = historyFile(workspaceDir, scene);
  const revision = readPcbReviewContract(workspaceDir).copper_revision;
  let persistence = file ? 'workspace' : 'unavailable';
  let h: History;
  try {
    h = readHistory(file);
  } catch {
    persistence = 'read_error';
    h = readHistory();
  }

  // Promote only observations from a captured scene. A successful commit receipt
  // is a projection until a subsequent capture corroborates it.
  const previous = h.recent.at(-1);
  if (!h.best || before.metrics.non_gnd < h.best.non_gnd) {
    h.best = {
      non_gnd: before.metrics.non_gnd, stamp: beforeStamp, round: h.round,
      ...(previous?.stamp === beforeStamp ? { checkpoint_id: previous.checkpoint_id } : {}),
    };
    h.stalled = 0;
  }
  const attempt = ['applied', 'rejected', 'no_patch', 'failed'].includes(outcome);
  const projectedGain = applied && current.metrics.non_gnd < h.best.non_gnd;
  const open = [...current.open].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const repeats = h.recent.filter(r => r.stamp === stamp).length;
  if (attempt) {
    h.round++;
    if (before.metrics.non_gnd > 0 || current.metrics.non_gnd > 0 ||
        (h.official?.stamp === beforeStamp && h.official.revision === revision && h.official.non_gnd > 0)) h.stalled++;
    h.recent.push({
      round: h.round, tool, outcome, at: new Date().toISOString(), stamp,
      request: input.request,
      before: before.metrics.non_gnd, non_gnd: current.metrics.non_gnd,
      candidate: candidate?.diff.after, checkpoint_id: input.checkpoint,
      open: open.slice(0, 24).map(([name]) => name),
    });
    h.recent = h.recent.slice(-24);
  }
  if (input.official) {
    h.official = officialSample(input.official, stamp, h.round, revision);
    const s = h.official;
    const best = h.best_official;
    // Lexicographic comparison avoids equating individual DRC items with opens.
    // Note: incomplete reads clear `h.official` (never presenting stale data as current)
    // while `h.best_official` preserves the historical best valid official DRC capture.
    const comparison = s && best
      ? s.non_gnd - best.non_gnd || s.drc_errors - best.drc_errors || s.gnd - best.gnd
      : 0;
    if (s && (!best || comparison < 0)) {
      h.best_official = s;
      if (best) h.stalled = 0;
    }
  }
  if (file && persistence === 'workspace' && (attempt || input.official)) {
    try { saveHistory(file, h); } catch { persistence = 'write_error'; }
  }

  const stalled = projectedGain ? 0 : h.stalled;
  const fresh = !!h.official && !applied && h.official.stamp === stamp && h.official.revision === revision &&
    !h.recent.some(r => r.round > h.official!.round && r.outcome === 'applied');
  const checked = fresh ? h.official : undefined;
  const remaining = checked?.non_gnd ?? current.metrics.non_gnd;
  const refresh = !fresh && (!h.official || h.round - h.official.round >= 5 || !remaining || stalled >= 3);
  const showLayout = stalled >= 2 || outcome === 'deferred' || outcome === 'snapshot' || tool === 'analyze.congestion_probe' ||
    !current.metrics.tracks || outcome === 'rejected' || tool.startsWith('place.');
  const layout = showLayout ? layoutOptions(current.scene, input.lockedRefs(), input.blocks()) : undefined;
  const strategy = nextStrategy(remaining, checked, stalled, outcome === 'deferred', layout, current.metrics.tracks);

  // V49 P1-2/P1-3: Track concrete endpoint-set drift (catches flat-count net swapping like SUt1->TM_MMU2)
  // and connect shared EngineeringLedger (`intra_block_debt` + `sandbox.delivery_batches` + `effective_rules`).
  const effRules = resolveEffectiveDesignRules(current.scene, undefined, workspaceDir);
  const measuredForDrift =
    current.padIslands ? current : measureRouting(current.scene, true);
  const drift = observeLiveEndpointDrift(workspaceDir, measuredForDrift, {
    persist: outcome === 'snapshot' || outcome === 'applied' || outcome === 'official',
    strategy,
    rules: effRules,
  });
  const ledger = readEngineeringLedger(workspaceDir);
  const intraDebt = summarizeIntraBlockDebt(ledger);
  const topDebtBlock = intraDebt.by_block.find((b) => b.open_connections > 0);
  const nextBatch = ledger.sandbox?.delivery_batches?.find((b) => b.board_open_after < remaining);

  const next_action = (() => {
    if (strategy === 'fix_design_rules') {
      return {
        action: 'fix_design_rules',
        reason: '官方 DRC 报告线宽或过孔尺寸违规，请先对齐实板生效规则底线',
        ...(effRules.hasEditorRules ? { floor: { minTrackWidthMm: effRules.minTrackWidthMm, minViaHoleMm: effRules.minViaHoleMm, minViaDiameterMm: effRules.minViaDiameterMm } } : {}),
      };
    }
    if (drift.must_local_broken_count > 0) {
      return {
        action: 'restore_must_local_endpoints',
        reason: `${drift.must_local_broken_count} 个已承诺 must_local 局部支路发生重新断开`,
        reopened_nets: [...new Set(drift.reopened_endpoints.filter((r) => r.is_must_local).map((r) => r.net))].slice(0, 6),
      };
    }
    if (nextBatch && nextBatch.checkpoint_id) {
      return {
        action: 'apply_next_batch',
        stage: nextBatch.stage,
        checkpoint_id: nextBatch.checkpoint_id,
        ops: nextBatch.ops,
        reason: `沙箱已备好下一分批交付单（batch #${nextBatch.batch_index}, ${nextBatch.ops} ops <= 4000）`,
      };
    }
    if (remaining > 0 && topDebtBlock && strategy === 'route') {
      return {
        action: 'route_intra_block',
        block_id: topDebtBlock.blockId,
        target_nets: topDebtBlock.nets.slice(0, 24),
        open_connections: topDebtBlock.open_connections,
        ...(topDebtBlock.outlier_refs.length ? { outlier_refs: topDebtBlock.outlier_refs } : {}),
        reason: `按账本接管模块 ${topDebtBlock.blockId} 的块内待补连接（${topDebtBlock.open_connections} 条）`,
      };
    }
    return {
      action: strategy,
      reason:
        drift.reopened_endpoints.length > 0
          ? `检测到 ${drift.reopened_endpoints.length} 组既有连通端点漂移断开，优先收口避免拆东补西`
          : `按当前整板状态执行 ${strategy}`,
    };
  })();

  const routing_global = {
    scope: 'board', outcome, round: h.round, persistence,
    estimate: { ...current.metrics, source: applied ? 'projected' : 'captured', before: before.metrics.non_gnd,
      progress:boardProgress(current) },
    ...(candidate ? { candidate: {
      ...candidate.diff, reopened: candidate.reopened.slice(0, 6), reopened_count: candidate.reopened.length,
      progress:boardProgress(candidate.after),
      vias: candidate.after.metrics.vias, length_mm: candidate.after.metrics.length_mm,
      open_span_mm: candidate.after.metrics.open_span_mm,
      ...(tool.startsWith('place.') ? {
        tight_gaps: applied ? layout?.tight_gaps : auditSceneIcStreetDensity(candidate.after.scene).tightStreetCount,
      } : {}),
    } } : {}),
    best_observed: h.best, stalled_rounds: stalled, repeated_states: repeats,
    open: open.slice(0, 6).map(([net, count]) => ({
      net, count, recent_rounds: h.recent.filter(r => r.open.includes(net)).length,
    })),
    official: h.official ? { ...h.official, stale: !fresh } : null,
    best_official: h.best_official && {
      round: h.best_official.round, non_gnd: h.best_official.non_gnd, gnd: h.best_official.gnd,
      drc_errors: h.best_official.drc_errors, at: h.best_official.at,
    },
    refresh_due: refresh, strategy, next_action,
    ...(effRules.hasEditorRules ? { effective_rules: { minTrackWidthMm: effRules.minTrackWidthMm, minViaHoleMm: effRules.minViaHoleMm, minViaDiameterMm: effRules.minViaDiameterMm, minClearanceMm: effRules.minClearanceMm, rulesDigest: effRules.rulesDigest } } : {}),
    ...(drift.reopened_endpoints.length > 0 ? { endpoint_drift: { reopened_count: drift.reopened_endpoints.length, must_local_broken: drift.must_local_broken_count, sample: drift.reopened_endpoints.slice(0, 6) } } : {}),
    ...(intraDebt.total_deferred_connections > 0 ? { intra_block_debt: { total_deferred_connections: intraDebt.total_deferred_connections, must_local_open_count: intraDebt.must_local_open_count, top_blocks: intraDebt.by_block.slice(0, 4) } } : {}),
    ...(layout ? { layout: { ...layout, move_trials: moveTrials(current.scene, layout.move_aside, input) } } : {}),
  };
  return {
    routing_global,
    ...(outcome === 'snapshot' ? { analysis: { recent: h.recent.slice(-10) } } : {}),
  };
}

// A report failure must never turn a completed canvas transaction into a retry.
export function routingReceipt(input: Observation) {
  try {
    return summarize(input);
  } catch (err) {
    return { routing_global: { outcome: input.outcome, unavailable: true, error: String(err).slice(0, 180) } };
  }
}
