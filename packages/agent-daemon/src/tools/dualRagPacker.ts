/**
 * Dual-RAG Serial U-Shape Packer (`wave5_s3` §3.1).
 *
 * Mitigates "Lost in the Middle" across LessonSkillStore + SubcircuitStore + Distilled RAG:
 *   1. Deduplicates deterministically by `(stage, id)`.
 *   2. Places hard anchors (verified blockers, exact MPN/LCSC/net hits, verified receipts,
 *      tail audit checklists & waiver checks) ONLY into `head` and `tail` anchor slots.
 *   3. Interleaves soft evidence across sources (`lesson` / `subcircuit` / `scheme` / `part`)
 *      in `middle`, strictly respecting `maxItems` and `maxChars`.
 *   4. NEVER silently drops overflowing hard anchors: returns structured `dropped[]` +
 *      `needsHumanConfirm: true`.
 *   5. Provides `buildSignoffAndHandoffPacks` for V4 Stage S4 (SCH Signoff & PCB Handoff)
 *      with strictly separated mutually exclusive scopes (`audit` vs `pcb`).
 */
import crypto from 'node:crypto';
import type { LessonSeverity, LessonStage, LessonTrustLevel } from './lessonSkillStore.js';

export type RagSource = 'lesson' | 'subcircuit' | 'part' | 'scheme';
export type RagStage = LessonStage;
export type RagTrustLevel = LessonTrustLevel | 'community_verified';

export interface RagCandidate {
  id: string;
  source: RagSource;
  stage: RagStage;
  score: number;
  /** True for verified blockers, exact part/net matches, verified receipts, or mandatory tail checklists. */
  hard: boolean;
  text: string;
  trustLevel?: RagTrustLevel;
  severity?: LessonSeverity;
  evidenceHash?: string;
  /** Hint to pin this hard anchor into `tail` (e.g., end-of-context audit checklist / waiver reminder). */
  preferTail?: boolean;
  metadata?: Record<string, unknown>;
}

export interface RagPackBudget {
  maxItems: number;
  /** Maximum final rendered character budget (includes section headers, source/ID wrappers, and separators). */
  maxChars: number;
  /** Optional separate cap on raw candidate body characters (in addition to rendered `maxChars`). */
  maxBodyChars?: number;
  headSlots: number;
  tailSlots: number;
  /** Optional caller-supplied snapshot tag; otherwise deterministically hashed from packed items, budget, drops & conflicts. */
  snapshotVersion?: string;
}

export interface DroppedRagItem {
  id: string;
  stage: RagStage;
  source: RagSource;
  hard: boolean;
  reason: 'hard_anchor_slot_overflow' | 'hard_anchor_char_budget_overflow' | 'soft_budget_exceeded';
  /** Full 64-hex SHA-256 digest of the dropped candidate's text body (V2-P1-02). */
  textSha256?: string;
  /** Full 64-hex SHA-256 digest of the dropped candidate's structured metadata + body. */
  contentDigest?: string;
  severity?: LessonSeverity;
  trustLevel?: RagTrustLevel;
  evidenceHash?: string;
}

export interface RagCandidateConflict {
  id: string;
  stage: RagStage;
  sources: RagSource[];
  keptHash: string;
  discardedHash: string;
  reason: 'conflicting_evidence_for_same_id';
}

export interface NormalizedRagPackBudget {
  maxItems: number;
  maxChars: number;
  maxBodyChars?: number;
  headSlots: number;
  tailSlots: number;
}

export interface RagPack {
  head: RagCandidate[];
  middle: RagCandidate[];
  tail: RagCandidate[];
  dropped: DroppedRagItem[];
  droppedIds: string[];
  conflicts: RagCandidateConflict[];
  warnings: string[];
  needsHumanConfirm: boolean;
  /** Final rendered character count (exact `renderedText.length`, <= `budget.maxChars`). */
  totalChars: number;
  /** Sum of raw `item.text.length` across packed items. */
  bodyChars: number;
  /** Final rendered character count (`renderedText.length`). */
  renderedChars: number;
  snapshotVersion: string;
  renderedText: string;
  /** Normalized budget recorded by `packDualRag` so `evaluateRagPackGate` can recompute the authoritative hash. */
  budget?: NormalizedRagPackBudget;
}

export interface RagPackGateDecision {
  allowed: boolean;
  status: 'ready' | 'needs_human_confirm';
  snapshotVersion: string;
  packedIds: string[];
  droppedIds: string[];
  conflicts: RagCandidateConflict[];
  warnings: string[];
  reason?: string;
}

const SECTION_HEADER = {
  head: '## [HEAD HARD ANCHORS]',
  middle: '## [SUPPORTING EVIDENCE]',
  tail: '## [TAIL CHECKLIST & ANCHORS]',
} as const;

function sha256Full(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function sha256Short(text: string): string {
  return sha256Full(text).slice(0, 16);
}

function candidateContentDigestFull(c: RagCandidate): string {
  return sha256Full(
    `${c.source}|${c.hard ? '1' : '0'}|${c.severity ?? ''}|${c.trustLevel ?? ''}|${c.evidenceHash ?? ''}|${c.text}`,
  );
}

function candidateContentDigest(c: RagCandidate): string {
  return candidateContentDigestFull(c).slice(0, 16);
}

function formatItemLine(c: RagCandidate): string {
  return `- [${c.source}:${c.id}] ${c.text}`;
}

const TRUST_RANK: Record<string, number> = {
  board_proven: 4,
  verified: 3,
  community_verified: 2,
  candidate: 1,
};

function trustScore(t?: RagTrustLevel): number {
  return t ? (TRUST_RANK[t] ?? 0) : 0;
}

function severityScore(s?: LessonSeverity): number {
  return s === 'blocker' ? 2 : s === 'caution' ? 1 : 0;
}

function compareCandidates(a: RagCandidate, b: RagCandidate): number {
  if (a.hard !== b.hard) return a.hard ? -1 : 1;
  const sevDiff = severityScore(b.severity) - severityScore(a.severity);
  if (sevDiff !== 0) return sevDiff;
  const trDiff = trustScore(b.trustLevel) - trustScore(a.trustLevel);
  if (trDiff !== 0) return trDiff;
  const scoreDiff = (Number.isFinite(b.score) ? b.score : 0) - (Number.isFinite(a.score) ? a.score : 0);
  if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
  const idCmp = a.id.localeCompare(b.id);
  if (idCmp !== 0) return idCmp;
  return a.stage.localeCompare(b.stage);
}

function dedupeByStageAndId(candidates: readonly RagCandidate[]): {
  deduped: RagCandidate[];
  conflicts: RagCandidateConflict[];
  warnings: string[];
} {
  const bestByKey = new Map<string, { candidate: RagCandidate; digest: string }>();
  const conflicts: RagCandidateConflict[] = [];
  const warnings: string[] = [];

  for (const raw of candidates) {
    if (!raw || !raw.id) continue;
    const key = `${raw.stage}::${raw.id}`;
    const digest = candidateContentDigest(raw);
    const prev = bestByKey.get(key);
    if (!prev) {
      bestByKey.set(key, { candidate: raw, digest });
      continue;
    }
    if (prev.digest !== digest) {
      const rawWins = compareCandidates(raw, prev.candidate) < 0;
      const kept = rawWins ? { candidate: raw, digest } : prev;
      const discarded = rawWins ? prev : { candidate: raw, digest };
      bestByKey.set(key, kept);
      const sources = Array.from(new Set<RagSource>([kept.candidate.source, discarded.candidate.source]));
      conflicts.push({
        id: raw.id,
        stage: raw.stage,
        sources,
        keptHash: kept.digest,
        discardedHash: discarded.digest,
        reason: 'conflicting_evidence_for_same_id',
      });
      warnings.push(
        `[dual-rag-conflict] 相同证据 ID (${raw.stage}:${raw.id}) 存在冲突正文/哈希（保留 ${kept.digest}，丢弃 ${discarded.digest}），需人工复核`,
      );
    } else if (compareCandidates(raw, prev.candidate) < 0) {
      bestByKey.set(key, { candidate: raw, digest });
    }
  }

  return {
    deduped: Array.from(bestByKey.values()).map((v) => v.candidate),
    conflicts,
    warnings,
  };
}

function interleaveBySource(items: RagCandidate[]): RagCandidate[] {
  const order: RagSource[] = ['lesson', 'subcircuit', 'scheme', 'part'];
  const queues = new Map<RagSource, RagCandidate[]>();
  for (const src of order) queues.set(src, []);
  for (const it of items) {
    const q = queues.get(it.source);
    if (q) q.push(it);
    else queues.set(it.source, [it]);
  }
  const out: RagCandidate[] = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const q of queues.values()) {
      const next = q.shift();
      if (next) {
        out.push(next);
        progressed = true;
      }
    }
  }
  return out;
}

function computeSnapshotVersion(params: {
  head: readonly RagCandidate[];
  middle: readonly RagCandidate[];
  tail: readonly RagCandidate[];
  dropped: readonly DroppedRagItem[];
  conflicts: readonly RagCandidateConflict[];
  needsHumanConfirm: boolean;
  budget?: NormalizedRagPackBudget;
}): string {
  // V2-P1-02: NEVER trust or early-return caller-supplied `snapshotVersion`.
  // Always hash normalized budget + selected items (full text SHA-256) + dropped items (full text SHA-256 + contentDigest) + conflicts.
  const h = crypto.createHash('sha256');
  const b = params.budget;
  h.update(
    `V2|B|${b ? b.maxItems : ''}|${b ? b.maxChars : ''}|${b?.maxBodyChars ?? ''}|${b ? b.headSlots : ''}|${b ? b.tailSlots : ''}|${params.needsHumanConfirm ? '1' : '0'}\n`,
  );
  for (const [slot, arr] of [
    ['H', params.head],
    ['M', params.middle],
    ['T', params.tail],
  ] as const) {
    for (const c of arr) {
      const textDigest = sha256Full(c.text);
      h.update(
        `${slot}|${c.stage}|${c.source}|${c.id}|${c.hard ? '1' : '0'}|${c.severity ?? ''}|${c.trustLevel ?? ''}|${c.evidenceHash ?? ''}|${textDigest}\n`,
      );
    }
  }
  for (const d of params.dropped) {
    h.update(
      `D|${d.stage}|${d.source}|${d.id}|${d.hard ? '1' : '0'}|${d.reason}|${d.severity ?? ''}|${d.trustLevel ?? ''}|${d.evidenceHash ?? ''}|${d.textSha256 ?? ''}|${d.contentDigest ?? ''}\n`,
    );
  }
  for (const cf of params.conflicts) {
    h.update(`C|${cf.stage}|${cf.id}|${cf.keptHash}|${cf.discardedHash}|${cf.reason}\n`);
  }
  return `ragpack-${h.digest('hex').slice(0, 16)}`;
}

/**
 * Recompute the authoritative snapshot version directly from a `RagPack`'s selected items,
 * dropped items (including dropped body SHA-256 digests), conflicts, and budget.
 */
export function computeAuthoritativeRagPackSnapshotVersion(pack: RagPack): string {
  const effectiveNeedsConfirm =
    Boolean(pack.needsHumanConfirm) ||
    pack.dropped.some((d) => d.hard) ||
    pack.conflicts.length > 0;
  return computeSnapshotVersion({
    head: pack.head ?? [],
    middle: pack.middle ?? [],
    tail: pack.tail ?? [],
    dropped: pack.dropped ?? [],
    conflicts: pack.conflicts ?? [],
    needsHumanConfirm: effectiveNeedsConfirm,
    budget: pack.budget,
  });
}

function renderPack(head: RagCandidate[], middle: RagCandidate[], tail: RagCandidate[]): string {
  const sections: string[] = [];
  if (head.length > 0) {
    sections.push(`${SECTION_HEADER.head}\n${head.map(formatItemLine).join('\n')}`);
  }
  if (middle.length > 0) {
    sections.push(`${SECTION_HEADER.middle}\n${middle.map(formatItemLine).join('\n')}`);
  }
  if (tail.length > 0) {
    sections.push(`${SECTION_HEADER.tail}\n${tail.map(formatItemLine).join('\n')}`);
  }
  return sections.join('\n\n');
}

/**
 * Pack heterogeneous RAG candidates into U-shaped head/middle/tail slots with hard-anchor protection,
 * exact rendered-overhead accounting, conflict detection, and complete snapshot hashing.
 */
export function packDualRag(candidates: readonly RagCandidate[], budget: RagPackBudget): RagPack {
  const maxItems = Math.max(0, Math.floor(budget.maxItems));
  const maxChars = Math.max(0, Math.floor(budget.maxChars));
  const maxBodyChars =
    typeof budget.maxBodyChars === 'number' && Number.isFinite(budget.maxBodyChars)
      ? Math.max(0, Math.floor(budget.maxBodyChars))
      : undefined;
  const headCap = Math.max(0, Math.floor(budget.headSlots));
  const tailCap = Math.max(0, Math.floor(budget.tailSlots));

  const { deduped: rawDeduped, conflicts, warnings } = dedupeByStageAndId(candidates);
  const deduped = rawDeduped.sort(compareCandidates);
  const hardItems = deduped.filter((c) => c.hard);
  const softItems = interleaveBySource(deduped.filter((c) => !c.hard));

  const head: RagCandidate[] = [];
  const middle: RagCandidate[] = [];
  const tail: RagCandidate[] = [];
  const dropped: DroppedRagItem[] = [];
  let usedItems = 0;
  let usedBodyChars = 0;
  let usedRenderedChars = 0;
  let needsHumanConfirm = conflicts.length > 0;

  const nonEmptySections = (): number =>
    (head.length > 0 ? 1 : 0) + (middle.length > 0 ? 1 : 0) + (tail.length > 0 ? 1 : 0);

  const renderedDelta = (target: 'head' | 'middle' | 'tail', item: RagCandidate): number => {
    const arr = target === 'head' ? head : target === 'middle' ? middle : tail;
    const lineLen = formatItemLine(item).length;
    if (arr.length === 0) {
      const sep = nonEmptySections() > 0 ? 2 : 0; // '\n\n' between sections
      return sep + SECTION_HEADER[target].length + 1 + lineLen; // header + '\n' + line
    }
    return 1 + lineLen; // '\n' + line
  };

  const tryPlaceHard = (item: RagCandidate, target: 'head' | 'tail'): 'placed' | 'slot_full' | 'budget_full' => {
    const cap = target === 'head' ? headCap : tailCap;
    const arr = target === 'head' ? head : tail;
    if (arr.length >= cap) return 'slot_full';
    if (usedItems + 1 > maxItems) return 'slot_full';
    const rDelta = renderedDelta(target, item);
    if (usedRenderedChars + rDelta > maxChars) return 'budget_full';
    if (maxBodyChars !== undefined && usedBodyChars + item.text.length > maxBodyChars) return 'budget_full';
    arr.push(item);
    usedItems += 1;
    usedBodyChars += item.text.length;
    usedRenderedChars += rDelta;
    return 'placed';
  };

  const makeDropped = (
    item: RagCandidate,
    hard: boolean,
    reason: DroppedRagItem['reason'],
  ): DroppedRagItem => ({
    id: item.id,
    stage: item.stage,
    source: item.source,
    hard,
    reason,
    textSha256: sha256Full(item.text),
    contentDigest: candidateContentDigestFull(item),
    ...(item.severity ? { severity: item.severity } : {}),
    ...(item.trustLevel ? { trustLevel: item.trustLevel } : {}),
    ...(item.evidenceHash ? { evidenceHash: item.evidenceHash } : {}),
  });

  // Phase 1a: place tail-preferred hard anchors (e.g., audit checklist / waiver reminders) in tail first
  const tailPreferredHard = hardItems.filter((c) => c.preferTail === true);
  const headPreferredHard = hardItems.filter((c) => c.preferTail !== true);

  for (const item of tailPreferredHard) {
    let status = tryPlaceHard(item, 'tail');
    if (status === 'slot_full') status = tryPlaceHard(item, 'head');
    if (status !== 'placed') {
      needsHumanConfirm = true;
      dropped.push(
        makeDropped(
          item,
          true,
          status === 'budget_full' ? 'hard_anchor_char_budget_overflow' : 'hard_anchor_slot_overflow',
        ),
      );
    }
  }

  // Phase 1b: place remaining hard anchors in head, overflowing into tail before dropping
  for (const item of headPreferredHard) {
    let status = tryPlaceHard(item, 'head');
    if (status === 'slot_full') status = tryPlaceHard(item, 'tail');
    if (status !== 'placed') {
      needsHumanConfirm = true;
      dropped.push(
        makeDropped(
          item,
          true,
          status === 'budget_full' ? 'hard_anchor_char_budget_overflow' : 'hard_anchor_slot_overflow',
        ),
      );
    }
  }

  // Phase 2: fill middle with interleaved soft evidence inside remaining item/rendered/body budget
  for (const item of softItems) {
    const rDelta = renderedDelta('middle', item);
    const overBody = maxBodyChars !== undefined && usedBodyChars + item.text.length > maxBodyChars;
    if (usedItems + 1 > maxItems || usedRenderedChars + rDelta > maxChars || overBody) {
      dropped.push(makeDropped(item, false, 'soft_budget_exceeded'));
      continue;
    }
    middle.push(item);
    usedItems += 1;
    usedBodyChars += item.text.length;
    usedRenderedChars += rDelta;
  }

  const normalizedBudget: NormalizedRagPackBudget = {
    maxItems,
    maxChars,
    ...(maxBodyChars !== undefined ? { maxBodyChars } : {}),
    headSlots: headCap,
    tailSlots: tailCap,
  };
  const renderedText = renderPack(head, middle, tail);
  const snapshotVersion = computeSnapshotVersion({
    head,
    middle,
    tail,
    dropped,
    conflicts,
    needsHumanConfirm,
    budget: normalizedBudget,
  });

  return {
    head,
    middle,
    tail,
    dropped,
    droppedIds: dropped.map((d) => d.id),
    conflicts,
    warnings,
    needsHumanConfirm,
    totalChars: renderedText.length,
    bodyChars: usedBodyChars,
    renderedChars: renderedText.length,
    snapshotVersion,
    renderedText,
    budget: normalizedBudget,
  };
}

/**
 * Workflow signoff/handoff gate helper for `RagPack` (P1-14 / V2-P1-02):
 * - Works identically across both `audit` signoff and `pcb` handoff stages.
 * - NEVER trusts caller-supplied `pack.snapshotVersion` or `pack.needsHumanConfirm`: always recomputes
 *   the authoritative snapshot version over selected items, dropped item SHA-256 digests, conflicts, and budget.
 * - Blocks automatic promotion/handoff whenever hard anchors overflowed, evidence conflicted,
 *   dropped items lack content digests, or `pack.snapshotVersion` was tampered/stale.
 */
export function evaluateRagPackGate(
  pack: RagPack,
  opts: { humanConfirmed?: boolean; confirmedSnapshotVersion?: string } = {},
): RagPackGateDecision {
  const head = Array.isArray(pack.head) ? pack.head : [];
  const middle = Array.isArray(pack.middle) ? pack.middle : [];
  const tail = Array.isArray(pack.tail) ? pack.tail : [];
  const dropped = Array.isArray(pack.dropped) ? pack.dropped : [];
  const conflicts = Array.isArray(pack.conflicts) ? pack.conflicts : [];
  const warnings = Array.isArray(pack.warnings) ? pack.warnings : [];
  const packedIds = [...head, ...middle, ...tail].map((c) => c.id);
  const droppedIds = dropped.map((d) => d.id);

  const effectiveNeedsConfirm =
    Boolean(pack.needsHumanConfirm) || dropped.some((d) => d.hard) || conflicts.length > 0;
  const authoritativeSnapshotVersion = computeAuthoritativeRagPackSnapshotVersion({
    ...pack,
    head,
    middle,
    tail,
    dropped,
    conflicts,
    needsHumanConfirm: effectiveNeedsConfirm,
  });

  const missingDigestDrops = dropped.filter(
    (d) => !(typeof d.textSha256 === 'string' && /^[0-9a-f]{64}$/i.test(d.textSha256)) &&
           !(typeof d.contentDigest === 'string' && /^[0-9a-f]{64}$/i.test(d.contentDigest)),
  );
  if (missingDigestDrops.length > 0) {
    return {
      allowed: false,
      status: 'needs_human_confirm',
      snapshotVersion: authoritativeSnapshotVersion,
      packedIds,
      droppedIds,
      conflicts,
      warnings,
      reason: `dropped_items_missing_content_digest(${missingDigestDrops.map((d) => d.id).join(',')})`,
    };
  }

  const claimedVersion = typeof pack.snapshotVersion === 'string' ? pack.snapshotVersion.trim() : '';
  if (claimedVersion && claimedVersion !== authoritativeSnapshotVersion) {
    return {
      allowed: false,
      status: 'needs_human_confirm',
      snapshotVersion: authoritativeSnapshotVersion,
      packedIds,
      droppedIds,
      conflicts,
      warnings,
      reason: `snapshot_version_mismatch(claimed=${claimedVersion},authoritative=${authoritativeSnapshotVersion})`,
    };
  }

  if (!effectiveNeedsConfirm) {
    return {
      allowed: true,
      status: 'ready',
      snapshotVersion: authoritativeSnapshotVersion,
      packedIds,
      droppedIds,
      conflicts,
      warnings,
    };
  }
  const confirmed =
    opts.humanConfirmed === true &&
    typeof opts.confirmedSnapshotVersion === 'string' &&
    opts.confirmedSnapshotVersion.trim() === authoritativeSnapshotVersion;
  if (confirmed) {
    return {
      allowed: true,
      status: 'ready',
      snapshotVersion: authoritativeSnapshotVersion,
      packedIds,
      droppedIds,
      conflicts,
      warnings,
    };
  }
  const reasons: string[] = [];
  const droppedHard = dropped.filter((d) => d.hard);
  if (droppedHard.length > 0) {
    reasons.push(`hard_anchors_dropped(${droppedHard.map((d) => `${d.id}:${d.reason}`).join(',')})`);
  }
  if (conflicts.length > 0) {
    reasons.push(`evidence_conflicts(${conflicts.map((c) => c.id).join(',')})`);
  }
  return {
    allowed: false,
    status: 'needs_human_confirm',
    snapshotVersion: authoritativeSnapshotVersion,
    packedIds,
    droppedIds,
    conflicts,
    warnings,
    reason: reasons.join('; ') || 'rag_pack_requires_human_confirmation',
  };
}

export interface SignoffAndHandoffInput {
  auditCandidates: readonly RagCandidate[];
  handoffCandidates: readonly RagCandidate[];
  auditBudget?: Partial<RagPackBudget>;
  handoffBudget?: Partial<RagPackBudget>;
}

export interface SignoffAndHandoffPacksResult {
  auditPack: RagPack;
  handoffPack: RagPack;
  scopeIsolated: true;
  rejectedFromAuditCount: number;
  rejectedFromHandoffCount: number;
}

const DEFAULT_AUDIT_BUDGET: RagPackBudget = {
  maxItems: 8,
  maxChars: 6000,
  headSlots: 3,
  tailSlots: 3,
};

const DEFAULT_HANDOFF_BUDGET: RagPackBudget = {
  maxItems: 8,
  maxChars: 6000,
  headSlots: 3,
  tailSlots: 2,
};

/**
 * Strictly isolated two-pass Dual-RAG packing for V4 Stage S4 ("SCH Signoff & PCB Handoff"):
 *   - `auditPack` accepts ONLY `stage === 'audit'` candidates (never diluted by `pcb` items).
 *   - `handoffPack` accepts ONLY `stage === 'pcb'` candidates (never diluted by `audit` items).
 */
export function buildSignoffAndHandoffPacks(input: SignoffAndHandoffInput): SignoffAndHandoffPacksResult {
  const auditOnly = input.auditCandidates.filter((c) => c.stage === 'audit');
  const handoffOnly = input.handoffCandidates.filter((c) => c.stage === 'pcb');

  const auditPack = packDualRag(auditOnly, { ...DEFAULT_AUDIT_BUDGET, ...input.auditBudget });
  const handoffPack = packDualRag(handoffOnly, { ...DEFAULT_HANDOFF_BUDGET, ...input.handoffBudget });

  return {
    auditPack,
    handoffPack,
    scopeIsolated: true,
    rejectedFromAuditCount: input.auditCandidates.length - auditOnly.length,
    rejectedFromHandoffCount: input.handoffCandidates.length - handoffOnly.length,
  };
}

export interface PcbHandoffRagGateInput {
  pcbRagPack?: RagPack;
  pcbRagCandidates?: readonly RagCandidate[];
  pcbRagBudget?: Partial<RagPackBudget>;
  ragHumanConfirmed?: boolean;
  ragConfirmedSnapshotVersion?: string;
}

export interface PcbHandoffRagGateResult {
  pack: RagPack;
  gate: RagPackGateDecision;
  rejectedNonPcbCount: number;
}

/**
 * V2-P1-02: Stage-`pcb` Dual-RAG handoff gate helper for `/api/eda/pcb/handoff/save`.
 * Filters candidates strictly to `stage === 'pcb'`, packs with authoritative content-hashed snapshots,
 * and enforces the same human-confirmation gate as `audit` signoff.
 */
export function evaluatePcbHandoffRagGate(input: PcbHandoffRagGateInput): PcbHandoffRagGateResult {
  let pack: RagPack;
  let rejectedNonPcbCount = 0;

  if (input.pcbRagPack) {
    pack = input.pcbRagPack;
  } else {
    const raw = Array.isArray(input.pcbRagCandidates) ? input.pcbRagCandidates : [];
    const pcbOnly = raw.filter((c) => c && c.stage === 'pcb');
    rejectedNonPcbCount = raw.length - pcbOnly.length;
    pack = packDualRag(pcbOnly, { ...DEFAULT_HANDOFF_BUDGET, ...input.pcbRagBudget });
  }

  const gate = evaluateRagPackGate(pack, {
    humanConfirmed: input.ragHumanConfirmed,
    confirmedSnapshotVersion: input.ragConfirmedSnapshotVersion,
  });

  return {
    pack,
    gate,
    rejectedNonPcbCount,
  };
}
