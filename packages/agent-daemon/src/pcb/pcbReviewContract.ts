/**
 * Authoritative Host-Side PCB Review Contract, Dual-Track Revision Ledger & Hard Gates.
 *
 * Persists `.eda-agent/pcb-review-contract.json` (machine truth) and `.eda-agent/pcb-review-report.md`
 * (human & `pcb_floorplan` readable full defect/signoff ledger — never truncated to 320 chars!).
 *
 * Enforces deterministic, tamper-proof gates between `pcb_floorplan`, `pcb_review`, and `pcb_silkscreen`:
 * - Dual-track board revisions:
 *   - `copper_revision` bumps on every live copper/layout mutation -> auto-invalidates stale electrical signoff;
 *   - `silk_revision` bumps on silkscreen-only mutations -> preserves electrical signoff, requires silk DFM before export.
 * - Gate 2 (`apply` staged): requires prior `review_staged(staged_id)` with `ready_to_land === true`.
 * - Gate 3 (`electrical_signoff` pass): requires all 4 live gates (`ratlines`, `detailed_drc`, `dfm_electrical`,
 *   `simulate`) fresh at current `copper_revision`; official ratlines/DRC errors are strictly non-waivable;
 *   static DFM/Simulate false positives may be explicitly waived via `waivers[]` with engineering rationale.
 * - Gate 4 (`pcb_silkscreen` dispatch): requires active electrical signoff at current `copper_revision`.
 * - Gate 5 (`export` / `final_export`): requires active electrical signoff at current `copper_revision`, plus
 *   fresh `dfm_silkscreen` when silkscreen was modified after electrical signoff.
 */
import fs from 'node:fs';
import path from 'node:path';

export const PCB_REVIEW_CONTRACT_JSON_REL = '.eda-agent/pcb-review-contract.json';
export const PCB_REVIEW_CONTRACT_MD_REL = '.eda-agent/pcb-review-report.md';

export type PcbReviewStage = 'land_placement' | 'electrical_signoff' | 'final_export';
export type PcbReviewVerdict = 'landed' | 'rejected' | 'pass' | 'needs_fix' | 'exported' | 'reverted';
export type PcbReviewRepairScope = 'none' | 'live_micro' | 'sandbox_repack' | 'sch_sync' | 'silk_fix';

export interface PcbStructuredDefect {
  id: string;
  source: 'ratlines' | 'drc' | 'dfm' | 'sim' | 'staged' | 'silk' | 'review';
  rule_code: string;
  severity: 'blocker' | 'warn';
  ref?: string;
  net?: string;
  x_mm?: number;
  y_mm?: number;
  primitive_id?: string;
  actual?: string;
  standard?: string;
  scope: PcbReviewRepairScope;
  message: string;
  fix_hint?: string;
}

export interface PcbReviewWaiver {
  finding_id: string;
  rule_code?: string;
  reason: string;
  evidence_note?: string;
  recorded_at?: string;
}

export interface StagedReviewEvidence {
  staged_id: string;
  ready_to_land: boolean;
  verdict: string;
  schematic_ok: boolean;
  physical_ok: boolean;
  reasons?: string[];
  recorded_at: string;
}

export interface LandedApplyEvidence {
  staged_id: string;
  checkpoint_id?: string;
  copper_revision: number;
  recorded_at: string;
}

export interface RatlinesEvidence {
  complete: boolean;
  unrouted_count: number;
  zero_length_count: number;
  by_net: Record<string, number>;
  copper_revision: number;
  recorded_at: string;
}

export interface DetailedDrcEvidence {
  complete: boolean;
  passed: boolean;
  error_count: number;
  warning_count: number;
  by_type: Record<string, number>;
  top_violations: PcbStructuredDefect[];
  copper_revision: number;
  recorded_at: string;
}

export interface DfmGateEvidence {
  scope: 'electrical' | 'silkscreen' | 'all';
  verdict: string;
  counts: { blocker: number; warn: number; info: number; total: number };
  recommended_repair_scope: PcbReviewRepairScope;
  blocker_findings: PcbStructuredDefect[];
  repair_tickets: Array<{
    id: string;
    code: string;
    item: string;
    repair_hint: string;
    blocker_count: number;
    warn_count: number;
    refs: string[];
    nets: string[];
    action_summary: string;
  }>;
  copper_revision: number;
  silk_revision: number;
  recorded_at: string;
}

export interface SimulateGateEvidence {
  verdict: string;
  counts: { blocker: number; warn: number; info: number; total: number };
  recommended_repair_scope: PcbReviewRepairScope;
  summary_metrics: Record<string, unknown>;
  blocker_findings: PcbStructuredDefect[];
  repair_tickets: Array<{
    id: string;
    code: string;
    item: string;
    repair_hint: string;
    blocker_count: number;
    warn_count: number;
    refs: string[];
    nets: string[];
    action_summary: string;
  }>;
  copper_revision: number;
  recorded_at: string;
}

export interface ExportArtifactRecord {
  kind: string;
  output_path?: string;
  copper_revision: number;
  silk_revision: number;
  recorded_at: string;
}

export interface PcbReviewSubmissionRecord {
  round: number;
  review_stage: PcbReviewStage;
  verdict: PcbReviewVerdict;
  recommended_scope: PcbReviewRepairScope;
  staged_id?: string;
  checkpoint_id?: string;
  copper_revision: number;
  silk_revision: number;
  summary: string;
  open_blockers: PcbStructuredDefect[];
  waived_items: PcbReviewWaiver[];
  gate_snapshot: {
    ratlines: string;
    detailed_drc: string;
    dfm_electrical: string;
    simulate: string;
    dfm_silkscreen: string;
  };
  next_owner: 'pcb_floorplan' | 'user' | 'done';
  submitted_at: string;
}

export interface PcbReviewContractState {
  version: 1;
  copper_revision: number;
  silk_revision: number;
  last_copper_mutation_at?: string;
  last_copper_mutation_source?: string;
  last_silk_mutation_at?: string;
  last_silk_mutation_source?: string;
  evidence: {
    staged_review?: StagedReviewEvidence;
    landed_apply?: LandedApplyEvidence;
    ratlines?: RatlinesEvidence;
    detailed_drc?: DetailedDrcEvidence;
    dfm_electrical?: DfmGateEvidence;
    dfm_silkscreen?: DfmGateEvidence;
    simulate?: SimulateGateEvidence;
    exports: ExportArtifactRecord[];
  };
  electrical_signoff?: {
    passed: true;
    round: number;
    copper_revision: number;
    silk_revision_at_signoff: number;
    signed_at: string;
    waivers_count: number;
    summary: string;
  };
  silkscreen_signoff?: {
    passed: true;
    silk_revision: number;
    signed_at: string;
    waivers_count: number;
    summary: string;
  };
  latest_submission?: PcbReviewSubmissionRecord;
  rounds: PcbReviewSubmissionRecord[];
}

function emptyState(): PcbReviewContractState {
  return {
    version: 1,
    copper_revision: 0,
    silk_revision: 0,
    evidence: {
      exports: [],
    },
    rounds: [],
  };
}

export function getPcbReviewContractPaths(workspaceDir: string): { jsonPath: string; mdPath: string } {
  return {
    jsonPath: path.join(workspaceDir, PCB_REVIEW_CONTRACT_JSON_REL),
    mdPath: path.join(workspaceDir, PCB_REVIEW_CONTRACT_MD_REL),
  };
}

export function readPcbReviewContract(workspaceDir?: string | null): PcbReviewContractState {
  if (!workspaceDir || !workspaceDir.trim()) return emptyState();
  const { jsonPath } = getPcbReviewContractPaths(workspaceDir);
  try {
    if (!fs.existsSync(jsonPath)) return emptyState();
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Partial<PcbReviewContractState>;
    return {
      version: 1,
      copper_revision: typeof raw.copper_revision === 'number' && Number.isFinite(raw.copper_revision) ? raw.copper_revision : 0,
      silk_revision: typeof raw.silk_revision === 'number' && Number.isFinite(raw.silk_revision) ? raw.silk_revision : 0,
      ...(raw.last_copper_mutation_at ? { last_copper_mutation_at: raw.last_copper_mutation_at } : {}),
      ...(raw.last_copper_mutation_source ? { last_copper_mutation_source: raw.last_copper_mutation_source } : {}),
      ...(raw.last_silk_mutation_at ? { last_silk_mutation_at: raw.last_silk_mutation_at } : {}),
      ...(raw.last_silk_mutation_source ? { last_silk_mutation_source: raw.last_silk_mutation_source } : {}),
      evidence: {
        ...(raw.evidence ?? {}),
        exports: Array.isArray(raw.evidence?.exports) ? raw.evidence!.exports : [],
      },
      ...(raw.electrical_signoff ? { electrical_signoff: raw.electrical_signoff } : {}),
      ...(raw.silkscreen_signoff ? { silkscreen_signoff: raw.silkscreen_signoff } : {}),
      ...(raw.latest_submission ? { latest_submission: raw.latest_submission } : {}),
      rounds: Array.isArray(raw.rounds) ? raw.rounds : [],
    };
  } catch {
    return emptyState();
  }
}

function writePcbReviewContract(workspaceDir: string, state: PcbReviewContractState): void {
  const { jsonPath } = getPcbReviewContractPaths(workspaceDir);
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  const tmp = `${jsonPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, jsonPath);
}

function normalizeScope(raw: unknown): PcbReviewRepairScope {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'sandbox_repack') return 'sandbox_repack';
  if (s === 'live_micro') return 'live_micro';
  if (s === 'sch_sync') return 'sch_sync';
  if (s === 'silk_fix') return 'silk_fix';
  return 'none';
}

export function bumpCopperRevision(workspaceDir: string | undefined, source: string): PcbReviewContractState | null {
  if (!workspaceDir || !workspaceDir.trim()) return null;
  const state = readPcbReviewContract(workspaceDir);
  state.copper_revision += 1;
  state.last_copper_mutation_at = new Date().toISOString();
  state.last_copper_mutation_source = source;
  writePcbReviewContract(workspaceDir, state);
  return state;
}

export function bumpSilkRevision(workspaceDir: string | undefined, source: string): PcbReviewContractState | null {
  if (!workspaceDir || !workspaceDir.trim()) return null;
  const state = readPcbReviewContract(workspaceDir);
  state.silk_revision += 1;
  state.last_silk_mutation_at = new Date().toISOString();
  state.last_silk_mutation_source = source;
  writePcbReviewContract(workspaceDir, state);
  return state;
}

export function recordStagedReviewEvidence(
  workspaceDir: string | undefined,
  rev: Record<string, unknown>,
): void {
  if (!workspaceDir || !workspaceDir.trim()) return;
  const stagedId = typeof rev.staged_id === 'string' ? rev.staged_id.trim() : '';
  if (!stagedId) return;
  const state = readPcbReviewContract(workspaceDir);
  const schObj =
    rev.schematic_consistency && typeof rev.schematic_consistency === 'object'
      ? (rev.schematic_consistency as Record<string, unknown>)
      : undefined;
  const physObj =
    rev.physical_validation && typeof rev.physical_validation === 'object'
      ? (rev.physical_validation as Record<string, unknown>)
      : undefined;
  const reasons: string[] = [];
  if (schObj && schObj.ok === false) reasons.push('原理图/简报一致性未通过');
  if (physObj && physObj.ok === false) reasons.push('物理边界/碰撞校验未通过');
  const pack = rev.pack_connectivity as { status?: string; followup?: string } | undefined;
  if (pack?.status === 'blocked') reasons.push('拼板验连未通过，' + (pack.followup ?? '请重新拼板'));
  if (rev.status === 'applied') reasons.push('该暂存单已落盘过');
  state.evidence.staged_review = {
    staged_id: stagedId,
    ready_to_land: rev.ready_to_land === true,
    verdict: String(rev.verdict ?? (rev.ready_to_land === true ? 'pass' : 'fail')),
    schematic_ok: schObj ? schObj.ok !== false : true,
    physical_ok: physObj ? physObj.ok !== false : true,
    ...(reasons.length ? { reasons } : {}),
    recorded_at: new Date().toISOString(),
  };
  writePcbReviewContract(workspaceDir, state);
}

export function recordLandedApplyEvidence(
  workspaceDir: string | undefined,
  stagedId: string,
  checkpointId?: string,
): void {
  if (!workspaceDir || !workspaceDir.trim()) return;
  const state = readPcbReviewContract(workspaceDir);
  state.copper_revision += 1;
  state.last_copper_mutation_at = new Date().toISOString();
  state.last_copper_mutation_source = `apply_staged:${stagedId}`;
  state.evidence.landed_apply = {
    staged_id: stagedId,
    ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
    copper_revision: state.copper_revision,
    recorded_at: new Date().toISOString(),
  };
  writePcbReviewContract(workspaceDir, state);
}

export function recordRatlinesEvidence(
  workspaceDir: string | undefined,
  res: Record<string, unknown>,
): void {
  if (!workspaceDir || !workspaceDir.trim() || res?.ok === false) return;
  const state = readPcbReviewContract(workspaceDir);
  const unrouted = Number(res.unroutedCount ?? res.unrouted_count ?? -1);
  const zeroLen = Number(res.zeroLengthCount ?? res.zero_length_count ?? 0);
  const byNetRaw = (res.byNet ?? res.by_net ?? {}) as Record<string, unknown>;
  const byNet: Record<string, number> = {};
  for (const [k, v] of Object.entries(byNetRaw)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) byNet[k] = n;
  }
  state.evidence.ratlines = {
    complete: res.complete !== false && Number.isFinite(unrouted) && unrouted >= 0,
    unrouted_count: Number.isFinite(unrouted) && unrouted >= 0 ? unrouted : 999,
    zero_length_count: Number.isFinite(zeroLen) && zeroLen >= 0 ? zeroLen : 0,
    by_net: byNet,
    copper_revision: state.copper_revision,
    recorded_at: new Date().toISOString(),
  };
  writePcbReviewContract(workspaceDir, state);
}

export function recordDetailedDrcEvidence(
  workspaceDir: string | undefined,
  res: Record<string, unknown>,
): void {
  if (!workspaceDir || !workspaceDir.trim() || res?.ok === false) return;
  const state = readPcbReviewContract(workspaceDir);
  const errCount = Number(res.errorCount ?? res.error_count ?? res.total_errors ?? (res.passed === true ? 0 : 1));
  const warnCount = Number(res.warningCount ?? res.warning_count ?? 0);
  const byTypeRaw = (res.byType ?? res.by_type ?? {}) as Record<string, unknown>;
  const byType: Record<string, number> = {};
  for (const [k, v] of Object.entries(byTypeRaw)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) byType[k] = n;
  }
  const rawViolations = Array.isArray(res.violations)
    ? (res.violations as Array<Record<string, unknown>>)
    : Array.isArray(res.errors)
      ? (res.errors as Array<Record<string, unknown>>)
      : [];
  const topViolations: PcbStructuredDefect[] = rawViolations.slice(0, 20).map((v, idx) => ({
    id: `DRC-${String(idx + 1).padStart(3, '0')}`,
    source: 'drc',
    rule_code: String(v.type ?? v.rule ?? v.errorType ?? 'official_drc'),
    severity: 'blocker',
    ...(typeof v.ref === 'string' && v.ref ? { ref: v.ref } : {}),
    ...(typeof v.net === 'string' && v.net ? { net: v.net } : {}),
    ...(typeof v.xMm === 'number' ? { x_mm: v.xMm } : typeof v.x_mm === 'number' ? { x_mm: v.x_mm } : {}),
    ...(typeof v.yMm === 'number' ? { y_mm: v.yMm } : typeof v.y_mm === 'number' ? { y_mm: v.y_mm } : {}),
    ...(typeof v.primitiveId === 'string' ? { primitive_id: v.primitiveId } : typeof v.id === 'string' ? { primitive_id: v.id } : {}),
    scope: 'live_micro',
    message: String(v.message ?? v.description ?? v.reason ?? v.type ?? '官方 DRC 违规'),
  }));
  state.evidence.detailed_drc = {
    complete: res.complete !== false,
    passed: res.passed === true && errCount === 0,
    error_count: Number.isFinite(errCount) && errCount >= 0 ? errCount : 1,
    warning_count: Number.isFinite(warnCount) && warnCount >= 0 ? warnCount : 0,
    by_type: byType,
    top_violations: topViolations,
    copper_revision: state.copper_revision,
    recorded_at: new Date().toISOString(),
  };
  writePcbReviewContract(workspaceDir, state);
}

export function recordDfmEvidence(
  workspaceDir: string | undefined,
  report: Record<string, unknown>,
  effectiveScope: 'electrical' | 'silkscreen' | 'all' = 'all',
): void {
  if (!workspaceDir || !workspaceDir.trim() || report?.ok === false) return;
  const state = readPcbReviewContract(workspaceDir);
  const countsRaw = (report.counts && typeof report.counts === 'object' ? report.counts : {}) as Record<string, unknown>;
  const counts = {
    blocker: Number(countsRaw.blocker ?? 0) || 0,
    warn: Number(countsRaw.warn ?? 0) || 0,
    info: Number(countsRaw.info ?? 0) || 0,
    total: Number(countsRaw.total ?? 0) || 0,
  };
  const findingsRaw = Array.isArray(report.findings) ? (report.findings as Array<Record<string, unknown>>) : [];
  const blockerFindings: PcbStructuredDefect[] = findingsRaw
    .filter((f) => String(f.severity ?? '').toLowerCase() === 'blocker')
    .slice(0, 40)
    .map((f, idx) => ({
      id: String(f.id ?? `DFM-${String(idx + 1).padStart(3, '0')}`),
      source: effectiveScope === 'silkscreen' ? 'silk' : 'dfm',
      rule_code: String(f.code ?? 'dfm_blocker'),
      severity: 'blocker',
      ...(Array.isArray(f.refs) && f.refs.length ? { ref: String(f.refs[0]) } : typeof f.nearest_ref === 'string' && f.nearest_ref ? { ref: f.nearest_ref } : {}),
      ...(typeof f.net === 'string' && f.net ? { net: f.net } : Array.isArray(f.nets) && f.nets.length ? { net: String(f.nets[0]) } : {}),
      ...(typeof f.x_mm === 'number' ? { x_mm: f.x_mm } : {}),
      ...(typeof f.y_mm === 'number' ? { y_mm: f.y_mm } : {}),
      ...(typeof f.primitive_id === 'string' && f.primitive_id ? { primitive_id: f.primitive_id } : {}),
      ...(typeof f.actual_value === 'string' ? { actual: f.actual_value } : {}),
      ...(typeof f.standard_value === 'string' ? { standard: f.standard_value } : {}),
      scope: effectiveScope === 'silkscreen' ? 'silk_fix' : normalizeScope(f.repair_hint || 'live_micro'),
      message: String(f.message ?? f.item ?? 'DFM 阻断缺陷'),
    }));
  const ticketsRaw = Array.isArray(report.repair_tickets) ? (report.repair_tickets as Array<Record<string, unknown>>) : [];
  const repairTickets = ticketsRaw.slice(0, 20).map((t) => ({
    id: String(t.id ?? ''),
    code: String(t.code ?? ''),
    item: String(t.item ?? ''),
    repair_hint: String(t.repair_hint ?? 'live_micro'),
    blocker_count: Number(t.blocker_count ?? 0) || 0,
    warn_count: Number(t.warn_count ?? 0) || 0,
    refs: Array.isArray(t.refs) ? t.refs.map(String) : [],
    nets: Array.isArray(t.nets) ? t.nets.map(String) : [],
    action_summary: String(t.action_summary ?? ''),
  }));
  const entry: DfmGateEvidence = {
    scope: effectiveScope,
    verdict: String(report.verdict ?? (counts.blocker > 0 ? 'fail' : 'pass')),
    counts,
    recommended_repair_scope: normalizeScope(report.recommended_repair_scope),
    blocker_findings: blockerFindings,
    repair_tickets: repairTickets,
    copper_revision: state.copper_revision,
    silk_revision: state.silk_revision,
    recorded_at: new Date().toISOString(),
  };
  if (effectiveScope === 'silkscreen') {
    state.evidence.dfm_silkscreen = entry;
    if (entry.verdict !== 'fail' && entry.counts.blocker === 0) {
      state.silkscreen_signoff = {
        passed: true,
        silk_revision: state.silk_revision,
        signed_at: entry.recorded_at,
        waivers_count: 0,
        summary: `丝印 DFM 核验通过（silk_revision=${state.silk_revision}, 0 blocker）`,
      };
    }
  } else {
    state.evidence.dfm_electrical = entry;
    if (effectiveScope === 'all') {
      state.evidence.dfm_silkscreen = { ...entry, scope: 'silkscreen' };
    }
  }
  writePcbReviewContract(workspaceDir, state);
}

export function recordSimulateEvidence(
  workspaceDir: string | undefined,
  report: Record<string, unknown>,
): void {
  if (!workspaceDir || !workspaceDir.trim() || report?.ok === false) return;
  const state = readPcbReviewContract(workspaceDir);
  const countsRaw = (report.counts && typeof report.counts === 'object' ? report.counts : {}) as Record<string, unknown>;
  const counts = {
    blocker: Number(countsRaw.blocker ?? 0) || 0,
    warn: Number(countsRaw.warn ?? 0) || 0,
    info: Number(countsRaw.info ?? 0) || 0,
    total: Number(countsRaw.total ?? 0) || 0,
  };
  const findingsRaw = Array.isArray(report.findings) ? (report.findings as Array<Record<string, unknown>>) : [];
  const blockerFindings: PcbStructuredDefect[] = findingsRaw
    .filter((f) => String(f.severity ?? '').toLowerCase() === 'blocker')
    .slice(0, 30)
    .map((f, idx) => ({
      id: String(f.id ?? `SIM-${String(idx + 1).padStart(3, '0')}`),
      source: 'sim',
      rule_code: String(f.code ?? 'sim_blocker'),
      severity: 'blocker',
      ...(Array.isArray(f.refs) && f.refs.length ? { ref: String(f.refs[0]) } : {}),
      ...(Array.isArray(f.nets) && f.nets.length ? { net: String(f.nets[0]) } : typeof f.net === 'string' && f.net ? { net: f.net } : {}),
      ...(typeof f.x_mm === 'number' ? { x_mm: f.x_mm } : {}),
      ...(typeof f.y_mm === 'number' ? { y_mm: f.y_mm } : {}),
      ...(typeof f.actual_value === 'string' ? { actual: f.actual_value } : {}),
      ...(typeof f.standard_value === 'string' ? { standard: f.standard_value } : {}),
      scope: normalizeScope(f.repair_hint || 'live_micro'),
      message: String(f.message ?? f.item ?? '实板后仿真阻断风险'),
    }));
  const ticketsRaw = Array.isArray(report.repair_tickets) ? (report.repair_tickets as Array<Record<string, unknown>>) : [];
  const repairTickets = ticketsRaw.slice(0, 20).map((t) => ({
    id: String(t.id ?? ''),
    code: String(t.code ?? ''),
    item: String(t.item ?? ''),
    repair_hint: String(t.repair_hint ?? 'live_micro'),
    blocker_count: Number(t.blocker_count ?? 0) || 0,
    warn_count: Number(t.warn_count ?? 0) || 0,
    refs: Array.isArray(t.refs) ? t.refs.map(String) : [],
    nets: Array.isArray(t.nets) ? t.nets.map(String) : [],
    action_summary: String(t.action_summary ?? ''),
  }));
  state.evidence.simulate = {
    verdict: String(report.verdict ?? (counts.blocker > 0 ? 'fail' : 'pass')),
    counts,
    recommended_repair_scope: normalizeScope(report.recommended_repair_scope),
    summary_metrics:
      report.summary_metrics && typeof report.summary_metrics === 'object'
        ? (report.summary_metrics as Record<string, unknown>)
        : {},
    blocker_findings: blockerFindings,
    repair_tickets: repairTickets,
    copper_revision: state.copper_revision,
    recorded_at: new Date().toISOString(),
  };
  writePcbReviewContract(workspaceDir, state);
}

export function recordExportEvidence(
  workspaceDir: string | undefined,
  kind: string,
  outputPath?: string,
): void {
  if (!workspaceDir || !workspaceDir.trim()) return;
  const state = readPcbReviewContract(workspaceDir);
  state.evidence.exports.push({
    kind,
    ...(outputPath ? { output_path: outputPath } : {}),
    copper_revision: state.copper_revision,
    silk_revision: state.silk_revision,
    recorded_at: new Date().toISOString(),
  });
  if (state.evidence.exports.length > 30) {
    state.evidence.exports = state.evidence.exports.slice(-30);
  }
  writePcbReviewContract(workspaceDir, state);
}

// ============================================================================
// Hard Gates (Gate 2, Gate 3, Gate 4, Gate 5)
// ============================================================================

export interface GateCheckResult {
  ok: boolean;
  code?: string;
  error?: string;
  details?: Record<string, unknown>;
}

/** Gate 2: `apply(staged_id)` must follow an explicit `review_staged(staged_id)` with `ready_to_land === true`. */
export function checkApplyStagedGate(workspaceDir: string | undefined, stagedId: string): GateCheckResult {
  if (!workspaceDir || !workspaceDir.trim()) return { ok: true };
  const state = readPcbReviewContract(workspaceDir);
  const rev = state.evidence.staged_review;
  if (!rev || rev.staged_id !== stagedId) {
    return {
      ok: false,
      code: 'apply_requires_review_staged',
      error: `门禁拦截（Gate 2）：禁止跳过审单直接落盘暂存单 ${stagedId}！请先调用 eda_pcb_patch(action="review_staged", staged_id="${stagedId}") 完成原理图一致性、物理碰撞与视觉色块图核验。`,
      details: { staged_id: stagedId, last_reviewed_staged_id: rev?.staged_id ?? null },
    };
  }
  if (!rev.ready_to_land) {
    return {
      ok: false,
      code: 'staged_not_ready_to_land',
      error: `门禁拦截（Gate 2）：暂存单 ${stagedId} 审单结论为 ${rev.verdict}（ready_to_land=false${rev.reasons?.length ? `：${rev.reasons.join('；')}` : ''}），禁止强行落盘！请调用 eda_pcb_review_submit(review_stage="land_placement", verdict="rejected", ...) 打回 pcb_floorplan 修正。`,
      details: { staged_id: stagedId, staged_review: rev },
    };
  }
  return { ok: true };
}

/** Gate 4: `pcb_silkscreen` dispatch requires active electrical signoff on current `copper_revision`. */
export function checkSilkscreenDispatchGate(workspaceDir: string | undefined): GateCheckResult {
  if (!workspaceDir || !workspaceDir.trim()) return { ok: true };
  const state = readPcbReviewContract(workspaceDir);
  const signoff = state.electrical_signoff;
  if (!signoff || !signoff.passed) {
    return {
      ok: false,
      code: 'silkscreen_requires_electrical_signoff',
      error: `门禁拦截（Gate 4）：电气绝对优先！当前工程尚未由 pcb_review 完成「电气四重终审签收」（electrical_signoff=pass），禁止提前派发 pcb_silkscreen。请先完成布线/铺铜并由 pcb_review 通过四重终审后再启动丝印美工。`,
      details: { copper_revision: state.copper_revision, electrical_signoff: null },
    };
  }
  if (signoff.copper_revision !== state.copper_revision) {
    return {
      ok: false,
      code: 'electrical_signoff_stale',
      error: `门禁拦截（Gate 4）：实板铜皮已在电气签收后发生变更（签收版本 copper_revision=${signoff.copper_revision}，当前版本 copper_revision=${state.copper_revision}，最近改动：${state.last_copper_mutation_source ?? 'unknown'}），原电气签收已自动失效！请先派 pcb_review 重跑 electrical_signoff 签收后再启动 pcb_silkscreen。`,
      details: {
        signed_copper_revision: signoff.copper_revision,
        current_copper_revision: state.copper_revision,
        last_copper_mutation_source: state.last_copper_mutation_source,
      },
    };
  }
  return { ok: true, details: { copper_revision: state.copper_revision, electrical_signoff: signoff } };
}

/** Gate 5: `export` requires fresh electrical signoff (+ fresh silkscreen DFM if silk was touched afterwards). */
export function checkExportGate(workspaceDir: string | undefined): GateCheckResult {
  if (!workspaceDir || !workspaceDir.trim()) return { ok: true };
  const state = readPcbReviewContract(workspaceDir);
  const elecGate = checkSilkscreenDispatchGate(workspaceDir);
  if (!elecGate.ok) {
    return {
      ok: false,
      code: 'export_requires_electrical_signoff',
      error: `门禁拦截（Gate 5）：禁止在未通过当前铜皮版本电气四重终审时导出制板文件！（当前 copper_revision=${state.copper_revision}，已签收版本=${state.electrical_signoff?.copper_revision ?? '无'}）。请先跑齐 ratlines + detailed_drc + eda_pcb_dfm_check(scope="electrical") + eda_pcb_simulate 并调用 eda_pcb_review_submit(review_stage="electrical_signoff", verdict="pass")。`,
      details: elecGate.details,
    };
  }
  const signedSilkRev = state.electrical_signoff!.silk_revision_at_signoff;
  if (state.silk_revision > signedSilkRev) {
    const silkDfm = state.evidence.dfm_silkscreen;
    const silkFresh = silkDfm && silkDfm.silk_revision === state.silk_revision;
    const silkOk =
      silkFresh &&
      silkDfm.verdict !== 'fail' &&
      silkDfm.counts.blocker === 0;
    const silkSigned =
      state.silkscreen_signoff?.passed === true &&
      state.silkscreen_signoff.silk_revision === state.silk_revision;
    if (!silkOk && !silkSigned) {
      return {
        ok: false,
        code: 'export_requires_silkscreen_dfm',
        error: `门禁拦截（Gate 5）：电气签收后丝印发生过修改（silk_revision=${state.silk_revision} > 签收时 ${signedSilkRev}），导出制板文件前必须先运行 eda_pcb_dfm_check(scope="silkscreen") 并确保 0 丝印阻断！`,
        details: {
          current_silk_revision: state.silk_revision,
          dfm_silkscreen: silkDfm ? { silk_revision: silkDfm.silk_revision, verdict: silkDfm.verdict, blockers: silkDfm.counts.blocker } : null,
        },
      };
    }
  }
  return { ok: true };
}

function isFindingWaived(finding: PcbStructuredDefect, waivers: ReadonlyArray<PcbReviewWaiver>): boolean {
  const fid = finding.id.trim().toUpperCase();
  const code = finding.rule_code.trim().toUpperCase();
  return waivers.some((w) => {
    const wid = w.finding_id.trim().toUpperCase();
    const wcode = (w.rule_code ?? '').trim().toUpperCase();
    if (wid && wid === fid) return true;
    if (wid && wid === code) return true;
    if (wcode && wcode === code && (!wid || wid === '*')) return true;
    return false;
  });
}

function buildGateSnapshot(state: PcbReviewContractState): PcbReviewSubmissionRecord['gate_snapshot'] {
  const curCu = state.copper_revision;
  const curSilk = state.silk_revision;
  const ev = state.evidence;
  const fmtCu = (recRev: number | undefined, label: string) =>
    recRev === undefined ? '未运行' : recRev !== curCu ? `已过期(rev ${recRev}≠${curCu}) · ${label}` : label;
  const ratStr = !ev.ratlines
    ? '未运行'
    : fmtCu(
        ev.ratlines.copper_revision,
        ev.ratlines.complete && ev.ratlines.unrouted_count === 0
          ? 'PASS (0 未通飞线)'
          : `FAIL (未通 ${ev.ratlines.unrouted_count}, 零长 ${ev.ratlines.zero_length_count})`,
      );
  const drcStr = !ev.detailed_drc
    ? '未运行'
    : fmtCu(
        ev.detailed_drc.copper_revision,
        ev.detailed_drc.complete && ev.detailed_drc.passed && ev.detailed_drc.error_count === 0
          ? `PASS (0 错 / ${ev.detailed_drc.warning_count} 警)`
          : `FAIL (${ev.detailed_drc.error_count} 错 / ${ev.detailed_drc.warning_count} 警)`,
      );
  const dfmStr = !ev.dfm_electrical
    ? '未运行'
    : fmtCu(
        ev.dfm_electrical.copper_revision,
        `${ev.dfm_electrical.verdict.toUpperCase()} (${ev.dfm_electrical.counts.blocker} blocker / ${ev.dfm_electrical.counts.warn} warn)`,
      );
  const simStr = !ev.simulate
    ? '未运行'
    : fmtCu(
        ev.simulate.copper_revision,
        `${ev.simulate.verdict.toUpperCase()} (${ev.simulate.counts.blocker} blocker / ${ev.simulate.counts.warn} warn)`,
      );
  const silkStr = !ev.dfm_silkscreen
    ? curSilk > (state.electrical_signoff?.silk_revision_at_signoff ?? 0)
      ? '待复核（丝印已改）'
      : '延后/未跑'
    : ev.dfm_silkscreen.silk_revision !== curSilk
      ? `已过期(silk rev ${ev.dfm_silkscreen.silk_revision}≠${curSilk})`
      : `${ev.dfm_silkscreen.verdict.toUpperCase()} (${ev.dfm_silkscreen.counts.blocker} blocker / ${ev.dfm_silkscreen.counts.warn} warn)`;

  return {
    ratlines: ratStr,
    detailed_drc: drcStr,
    dfm_electrical: dfmStr,
    simulate: simStr,
    dfm_silkscreen: silkStr,
  };
}

function collectCurrentMachineBlockers(state: PcbReviewContractState): PcbStructuredDefect[] {
  const out: PcbStructuredDefect[] = [];
  const curCu = state.copper_revision;
  const ev = state.evidence;

  if (ev.ratlines && ev.ratlines.copper_revision === curCu && (!ev.ratlines.complete || ev.ratlines.unrouted_count > 0)) {
    const netSummary = Object.entries(ev.ratlines.by_net)
      .slice(0, 8)
      .map(([n, c]) => `${n}(${c})`)
      .join(', ');
    out.push({
      id: 'RAT-001',
      source: 'ratlines',
      rule_code: 'official_unrouted_ratlines',
      severity: 'blocker',
      scope: 'live_micro',
      actual: `未通 ${ev.ratlines.unrouted_count} 条（零长 ${ev.ratlines.zero_length_count}）`,
      standard: '0 条未通飞线',
      message: `官方飞线未清零：${netSummary || `共 ${ev.ratlines.unrouted_count} 条`}`,
    });
  }
  if (ev.detailed_drc && ev.detailed_drc.copper_revision === curCu && (!ev.detailed_drc.complete || !ev.detailed_drc.passed || ev.detailed_drc.error_count > 0)) {
    if (ev.detailed_drc.top_violations.length > 0) {
      out.push(...ev.detailed_drc.top_violations);
    } else {
      out.push({
        id: 'DRC-001',
        source: 'drc',
        rule_code: 'official_drc_errors',
        severity: 'blocker',
        scope: 'live_micro',
        actual: `${ev.detailed_drc.error_count} 项官方 DRC 错误`,
        standard: '0 错误',
        message: `官方详查 DRC 未通过（${JSON.stringify(ev.detailed_drc.by_type)}）`,
      });
    }
  }
  if (ev.dfm_electrical && ev.dfm_electrical.copper_revision === curCu) {
    out.push(...ev.dfm_electrical.blocker_findings);
  }
  if (ev.simulate && ev.simulate.copper_revision === curCu) {
    out.push(...ev.simulate.blocker_findings);
  }
  if (ev.dfm_silkscreen && ev.dfm_silkscreen.silk_revision === state.silk_revision) {
    out.push(...ev.dfm_silkscreen.blocker_findings);
  }
  return out;
}

function renderPcbReviewReportMarkdown(state: PcbReviewContractState, sub: PcbReviewSubmissionRecord): string {
  const lines: string[] = [
    `# PCB 终审结构化交付单（第 ${sub.round} 轮 · ${sub.review_stage}）`,
    '',
    `- **终审结论 (verdict)**：\`${sub.verdict}\``,
    `- **建议修复路径 (recommended_scope)**：\`${sub.recommended_scope}\``,
    `- **下一责任方 (next_owner)**：\`${sub.next_owner}\``,
    `- **板级版本**：\`copper_revision=${sub.copper_revision}\` · \`silk_revision=${sub.silk_revision}\``,
    ...(sub.staged_id ? [`- **暂存单 (staged_id)**：\`${sub.staged_id}\``] : []),
    ...(sub.checkpoint_id ? [`- **落盘检查点 (checkpoint_id)**：\`${sub.checkpoint_id}\``] : []),
    `- **提交时间**：${sub.submitted_at}`,
    '',
    `## 摘要`,
    sub.summary,
    '',
    `## 四重真机闸门状态（copper_revision=${sub.copper_revision}）`,
    `| 闸门 | 状态 |`,
    `|---|---|`,
    `| 1a 官方飞线 (ratlines) | ${sub.gate_snapshot.ratlines} |`,
    `| 1b 官方详查 DRC (detailed_drc) | ${sub.gate_snapshot.detailed_drc} |`,
    `| 2 嘉立创电气 DFM (dfm_electrical) | ${sub.gate_snapshot.dfm_electrical} |`,
    `| 3 实板后仿真 SI/PI (simulate) | ${sub.gate_snapshot.simulate} |`,
    `| 4 丝印 DFM (dfm_silkscreen) | ${sub.gate_snapshot.dfm_silkscreen} |`,
    '',
  ];

  if (sub.open_blockers.length > 0) {
    lines.push(`## 未解阻断缺陷清单（共 ${sub.open_blockers.length} 条）`);
    lines.push(`| # | 来源/规则 | 位号/网络 | 坐标 (mm) | 图元 ID | 修复路径 | 详情 |`);
    lines.push(`|---|---|---|---|---|---|---|`);
    for (const d of sub.open_blockers) {
      const target = [d.ref, d.net].filter(Boolean).join(' / ') || '-';
      const coord = typeof d.x_mm === 'number' && typeof d.y_mm === 'number' ? `(${d.x_mm}, ${d.y_mm})` : '-';
      const detail = `${d.message}${d.actual ? ` [实测:${d.actual}${d.standard ? ` vs 标准:${d.standard}` : ''}]` : ''}${d.fix_hint ? ` → ${d.fix_hint}` : ''}`.replace(/\|/g, '｜');
      lines.push(`| ${d.id} | ${d.source}/${d.rule_code} | ${target} | ${coord} | ${d.primitive_id ?? '-'} | \`${d.scope}\` | ${detail} |`);
    }
    lines.push('');
  } else {
    lines.push(`## 未解阻断缺陷清单`);
    lines.push(`无未解阻断缺陷（0 blockers）。`);
    lines.push('');
  }

  if (sub.waived_items.length > 0) {
    lines.push(`## 显式工程豁免记录（共 ${sub.waived_items.length} 条 · 供用户审计）`);
    for (const w of sub.waived_items) {
      lines.push(`- **${w.finding_id}**${w.rule_code ? ` (\`${w.rule_code}\`)` : ''}：${w.reason}${w.evidence_note ? `（依据：${w.evidence_note}）` : ''}`);
    }
    lines.push('');
  }

  if (state.evidence.exports.length > 0) {
    lines.push(`## 已导出制板文件`);
    for (const ex of state.evidence.exports.slice(-10)) {
      lines.push(`- \`${ex.kind}\` (cu=${ex.copper_revision}, silk=${ex.silk_revision})：${ex.output_path ?? '已导出'} (${ex.recorded_at})`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export interface SubmitPcbReviewInput {
  review_stage: PcbReviewStage;
  verdict: PcbReviewVerdict;
  staged_id?: string;
  recommended_scope?: PcbReviewRepairScope;
  summary: string;
  defects?: Array<{
    id?: string;
    source?: PcbStructuredDefect['source'];
    rule_code?: string;
    severity?: 'blocker' | 'warn';
    ref?: string;
    net?: string;
    x_mm?: number;
    y_mm?: number;
    primitive_id?: string;
    actual?: string;
    standard?: string;
    scope?: PcbReviewRepairScope;
    message?: string;
    fix_hint?: string;
  }>;
  waivers?: Array<{
    finding_id: string;
    rule_code?: string;
    reason: string;
    evidence_note?: string;
  }>;
}

export interface SubmitPcbReviewResult {
  ok: boolean;
  code?: string;
  error?: string;
  submission?: PcbReviewSubmissionRecord;
  report_md_path?: string;
  contract_json_path?: string;
  missing_or_stale_gates?: string[];
  unwaived_blockers?: PcbStructuredDefect[];
  electrical_signoff_passed?: boolean;
}

/**
 * Gate 3 & Official Structured Review Submission (`eda_pcb_review_submit`).
 * Validates real daemon-recorded machine evidence before accepting `landed` / `pass` / `exported`,
 * persists `.eda-agent/pcb-review-contract.json` and `.eda-agent/pcb-review-report.md`,
 * and returns a structured payload for lossless parent callback.
 */
export function validateAndSubmitPcbReview(
  workspaceDir: string,
  input: SubmitPcbReviewInput,
): SubmitPcbReviewResult {
  const state = readPcbReviewContract(workspaceDir);
  const now = new Date().toISOString();
  const stage = input.review_stage;
  const verdict = input.verdict;
  const summary = String(input.summary ?? '').trim();
  if (!summary) {
    return { ok: false, code: 'missing_summary', error: 'eda_pcb_review_submit 必须提供非空 summary 结论摘要。' };
  }

  // Validate waivers format (every waiver requires >= 8 chars of real engineering justification)
  const rawWaivers = Array.isArray(input.waivers) ? input.waivers : [];
  const validWaivers: PcbReviewWaiver[] = [];
  for (const w of rawWaivers) {
    const fid = String(w?.finding_id ?? '').trim();
    const reason = String(w?.reason ?? '').trim();
    if (!fid || reason.length < 8) {
      return {
        ok: false,
        code: 'invalid_waiver',
        error: `豁免项 "${fid || '(空)'}" 必须提供 finding_id 与不少于 8 字的工程依据 reason（不得敷衍放行）。`,
      };
    }
    const upperCode = `${fid} ${w?.rule_code ?? ''}`.toUpperCase();
    if (/^RAT-|^DRC-|RATLINE|OFFICIAL_DRC|UNROUTED/.test(upperCode)) {
      return {
        ok: false,
        code: 'non_waivable_official_gate',
        error: `官方飞线（ratlines）与官方详查 DRC 错误属于硬底线，绝对禁止豁免（命中：${fid}）！请打回 pcb_floorplan 修复。`,
      };
    }
    validWaivers.push({
      finding_id: fid,
      ...(w.rule_code?.trim() ? { rule_code: w.rule_code.trim() } : {}),
      reason,
      ...(w.evidence_note?.trim() ? { evidence_note: w.evidence_note.trim() } : {}),
      recorded_at: now,
    });
  }

  const curCu = state.copper_revision;
  const ev = state.evidence;

  // Stage-specific hard server gates
  if (stage === 'land_placement' && verdict === 'landed') {
    const reqStaged = input.staged_id?.trim() || ev.landed_apply?.staged_id || ev.staged_review?.staged_id;
    if (!ev.landed_apply || (reqStaged && ev.landed_apply.staged_id !== reqStaged)) {
      return {
        ok: false,
        code: 'gate_land_apply_missing',
        error: `门禁拦截：尚未检测到暂存单 ${reqStaged || '(未指定)'} 的实板落盘记录！请先调用 eda_pcb_patch(action="apply", staged_id=...) 成功落盘后再提交 verdict="landed"。`,
      };
    }
  }

  if (stage === 'electrical_signoff' && verdict === 'pass') {
    const missingOrStale: string[] = [];
    const unwaived: PcbStructuredDefect[] = [];

    if (!ev.ratlines || ev.ratlines.copper_revision !== curCu) {
      missingOrStale.push(`ratlines(${!ev.ratlines ? '未运行' : `已过期 rev ${ev.ratlines.copper_revision}≠${curCu}`})`);
    } else if (!ev.ratlines.complete || ev.ratlines.unrouted_count > 0) {
      unwaived.push({
        id: 'RAT-001',
        source: 'ratlines',
        rule_code: 'official_unrouted_ratlines',
        severity: 'blocker',
        scope: 'live_micro',
        actual: `未通 ${ev.ratlines.unrouted_count} 条`,
        standard: '0 条未通飞线',
        message: '官方飞线未清零（绝对不可豁免）',
      });
    }

    if (!ev.detailed_drc || ev.detailed_drc.copper_revision !== curCu) {
      missingOrStale.push(`detailed_drc(${!ev.detailed_drc ? '未运行' : `已过期 rev ${ev.detailed_drc.copper_revision}≠${curCu}`})`);
    } else if (!ev.detailed_drc.complete || !ev.detailed_drc.passed || ev.detailed_drc.error_count > 0) {
      unwaived.push(
        ...(ev.detailed_drc.top_violations.length > 0
          ? ev.detailed_drc.top_violations
          : [
              {
                id: 'DRC-001',
                source: 'drc' as const,
                rule_code: 'official_drc_errors',
                severity: 'blocker' as const,
                scope: 'live_micro' as const,
                actual: `${ev.detailed_drc.error_count} 项官方 DRC 错误`,
                standard: '0 错误',
                message: '官方详查 DRC 未通过（绝对不可豁免）',
              },
            ]),
      );
    }

    if (!ev.dfm_electrical || ev.dfm_electrical.copper_revision !== curCu) {
      missingOrStale.push(`dfm_electrical(${!ev.dfm_electrical ? '未运行' : `已过期 rev ${ev.dfm_electrical.copper_revision}≠${curCu}`})`);
    } else {
      for (const f of ev.dfm_electrical.blocker_findings) {
        if (!isFindingWaived(f, validWaivers)) unwaived.push(f);
      }
    }

    if (!ev.simulate || ev.simulate.copper_revision !== curCu) {
      missingOrStale.push(`simulate(${!ev.simulate ? '未运行' : `已过期 rev ${ev.simulate.copper_revision}≠${curCu}`})`);
    } else {
      for (const f of ev.simulate.blocker_findings) {
        if (!isFindingWaived(f, validWaivers)) unwaived.push(f);
      }
    }

    if (missingOrStale.length > 0 || unwaived.length > 0) {
      const parts: string[] = [];
      if (missingOrStale.length > 0) parts.push(`缺失/过期闸门：${missingOrStale.join('、')}`);
      if (unwaived.length > 0) {
        parts.push(
          `存在 ${unwaived.length} 条未豁免阻断缺陷（${unwaived
            .slice(0, 5)
            .map((u) => `${u.id}:${u.rule_code}${u.ref ? `@${u.ref}` : ''}`)
            .join(', ')}）`,
        );
      }
      return {
        ok: false,
        code: 'electrical_signoff_gate_blocked',
        error: `门禁拦截（Gate 3 · 四重电气终审未满足签收条件）：${parts.join('；')}。请补跑缺失/过期闸门，若为真实缺陷请改传 verdict="needs_fix" 打回 pcb_floorplan；若确属静态 DFM/仿真误判，请在 waivers[] 中逐条登记 finding_id 与工程依据后重交。`,
        missing_or_stale_gates: missingOrStale,
        unwaived_blockers: unwaived,
      };
    }
  }

  if (stage === 'final_export' && verdict === 'exported') {
    const expGate = checkExportGate(workspaceDir);
    if (!expGate.ok) {
      return { ok: false, code: expGate.code, error: expGate.error };
    }
    const hasFreshExport = ev.exports.some(
      (e) => e.copper_revision === curCu && e.silk_revision === state.silk_revision,
    );
    if (!hasFreshExport) {
      return {
        ok: false,
        code: 'gate_export_artifact_missing',
        error: `门禁拦截：尚未检测到当前版本（copper_revision=${curCu}, silk_revision=${state.silk_revision}）的导出文件记录！请先调用 eda_pcb_patch(action="export", export_kind=...) 导出后再提交 verdict="exported"。`,
      };
    }
  }

  // Assemble complete structured open_blockers (auto-merged from daemon machine evidence + review defects)
  const manualDefects: PcbStructuredDefect[] = (Array.isArray(input.defects) ? input.defects : []).map((d, idx) => ({
    id: d.id?.trim() || `REV-${String(idx + 1).padStart(3, '0')}`,
    source: d.source ?? 'review',
    rule_code: d.rule_code?.trim() || 'review_defect',
    severity: d.severity === 'warn' ? 'warn' : 'blocker',
    ...(d.ref?.trim() ? { ref: d.ref.trim() } : {}),
    ...(d.net?.trim() ? { net: d.net.trim() } : {}),
    ...(typeof d.x_mm === 'number' ? { x_mm: d.x_mm } : {}),
    ...(typeof d.y_mm === 'number' ? { y_mm: d.y_mm } : {}),
    ...(d.primitive_id?.trim() ? { primitive_id: d.primitive_id.trim() } : {}),
    ...(d.actual?.trim() ? { actual: d.actual.trim() } : {}),
    ...(d.standard?.trim() ? { standard: d.standard.trim() } : {}),
    scope: normalizeScope(d.scope || input.recommended_scope || 'live_micro'),
    message: String(d.message ?? d.fix_hint ?? d.rule_code ?? '终审阻断项'),
    ...(d.fix_hint?.trim() ? { fix_hint: d.fix_hint.trim() } : {}),
  }));

  let openBlockers: PcbStructuredDefect[] = [];
  if (verdict === 'needs_fix' || verdict === 'rejected') {
    const machineBlockers =
      stage === 'land_placement'
        ? []
        : collectCurrentMachineBlockers(state).filter((b) => !isFindingWaived(b, validWaivers));
    const seen = new Set<string>();
    for (const d of [...manualDefects, ...machineBlockers]) {
      const key = `${d.id}|${d.rule_code}|${d.primitive_id ?? ''}|${d.ref ?? ''}|${d.net ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      openBlockers.push(d);
    }
    openBlockers = openBlockers.slice(0, 40);
  }

  // Infer recommended_scope cleanly if omitted
  let recScope: PcbReviewRepairScope = input.recommended_scope ? normalizeScope(input.recommended_scope) : 'none';
  if ((verdict === 'needs_fix' || verdict === 'rejected') && recScope === 'none') {
    if (stage === 'land_placement') {
      recScope = ev.staged_review && !ev.staged_review.schematic_ok ? 'sch_sync' : 'sandbox_repack';
    } else if (openBlockers.some((d) => d.scope === 'sandbox_repack')) {
      recScope = 'sandbox_repack';
    } else if (openBlockers.some((d) => d.scope === 'silk_fix')) {
      recScope = 'silk_fix';
    } else {
      recScope = 'live_micro';
    }
  }

  const nextRound = (state.rounds[state.rounds.length - 1]?.round ?? 0) + 1;
  const nextOwner: PcbReviewSubmissionRecord['next_owner'] =
    verdict === 'exported'
      ? 'done'
      : stage === 'electrical_signoff' && verdict === 'pass'
        ? 'pcb_floorplan'
        : 'pcb_floorplan';

  const submission: PcbReviewSubmissionRecord = {
    round: nextRound,
    review_stage: stage,
    verdict,
    recommended_scope: recScope,
    ...(input.staged_id?.trim() ? { staged_id: input.staged_id.trim() } : ev.landed_apply?.staged_id ? { staged_id: ev.landed_apply.staged_id } : {}),
    ...(stage === 'land_placement' && ev.landed_apply?.checkpoint_id ? { checkpoint_id: ev.landed_apply.checkpoint_id } : {}),
    copper_revision: curCu,
    silk_revision: state.silk_revision,
    summary,
    open_blockers: openBlockers,
    waived_items: validWaivers,
    gate_snapshot: buildGateSnapshot(state),
    next_owner: nextOwner,
    submitted_at: now,
  };

  if (stage === 'electrical_signoff' && verdict === 'pass') {
    state.electrical_signoff = {
      passed: true,
      round: nextRound,
      copper_revision: curCu,
      silk_revision_at_signoff: state.silk_revision,
      signed_at: now,
      waivers_count: validWaivers.length,
      summary,
    };
  }
  state.latest_submission = submission;
  state.rounds.push(submission);
  if (state.rounds.length > 20) state.rounds = state.rounds.slice(-20);

  writePcbReviewContract(workspaceDir, state);
  const { jsonPath, mdPath } = getPcbReviewContractPaths(workspaceDir);
  const md = renderPcbReviewReportMarkdown(state, submission);
  fs.writeFileSync(mdPath, md, 'utf8');

  return {
    ok: true,
    submission,
    report_md_path: mdPath,
    contract_json_path: jsonPath,
    electrical_signoff_passed:
      state.electrical_signoff?.passed === true && state.electrical_signoff.copper_revision === state.copper_revision,
  };
}

export function getPcbReviewContractSummary(workspaceDir: string | undefined): Record<string, unknown> {
  if (!workspaceDir || !workspaceDir.trim()) {
    return { exists: false, copper_revision: 0, silk_revision: 0 };
  }
  const state = readPcbReviewContract(workspaceDir);
  const { jsonPath, mdPath } = getPcbReviewContractPaths(workspaceDir);
  const elecValid =
    state.electrical_signoff?.passed === true && state.electrical_signoff.copper_revision === state.copper_revision;
  const silkGate = checkSilkscreenDispatchGate(workspaceDir);
  const exportGate = checkExportGate(workspaceDir);
  return {
    exists: fs.existsSync(jsonPath),
    contract_json_path: jsonPath,
    report_md_path: fs.existsSync(mdPath) ? mdPath : undefined,
    copper_revision: state.copper_revision,
    silk_revision: state.silk_revision,
    electrical_signoff_valid: elecValid,
    electrical_signoff: state.electrical_signoff ?? null,
    silkscreen_dispatch_allowed: silkGate.ok,
    silkscreen_dispatch_block_reason: silkGate.ok ? undefined : silkGate.error,
    export_allowed: exportGate.ok,
    export_block_reason: exportGate.ok ? undefined : exportGate.error,
    gate_snapshot: buildGateSnapshot(state),
    latest_submission: state.latest_submission ?? null,
    staged_review: state.evidence.staged_review ?? null,
    landed_apply: state.evidence.landed_apply ?? null,
  };
}
