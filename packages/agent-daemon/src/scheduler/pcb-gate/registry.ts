/**
 * Multi-project sharded PCB gate registry with atomic disk persistence.
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  BoardInvalidationListener,
  ModuleWorkOrder,
  PcbBoardIdentity,
  PcbGatePhase,
  PcbGateSchedulerOptions,
  PcbGateSerializedState,
} from './types.js';
import {
  isPcbUuidSuffixAlias,
  normalizeBoardPartitionKey,
  notifyBoardInvalidated,
  pickNonEmptyStr,
  resolveAndVerifyBoardRevisionInput,
} from './validators.js';
import { PcbGateScheduler } from './scheduler.js';

// ============================================================================
// P0-03: Multi-Project Sharded PCB Gate Registry + Atomic Disk Persistence
// ============================================================================

export interface PcbGateRegistryOptions {
  /** Optional JSON file path to persist all board partitions across daemon restarts. */
  persistPath?: string;
  defaultMaxConcurrentLocal?: number;
  defaultMaxReviewRounds?: number;
  /** V2-P0-03: Default true on Registry — require authoritative reconciled workOrders before lock. */
  requireVerifiedReconcile?: boolean;
  /** V2-P0-05: Default true on Registry — require real non-empty files & confirm/0-move evidence for P2/P3/P4. */
  requireStrictEvidence?: boolean;
  /** V2-P0-04: Hook invoked immediately on board reset or boardRevision change (e.g. invalidate layout tickets). */
  onBoardInvalidated?: BoardInvalidationListener;
}

interface PersistedRegistryFile {
  schemaVersion: 'pcb-gate-registry/v1';
  savedAt: string;
  partitions: Record<string, PcbGateSerializedState>;
}

export class PcbGateSchedulerRegistry {
  private readonly partitions = new Map<string, PcbGateScheduler>();
  private readonly persistPath: string | null;
  private readonly defaultMaxConcurrentLocal: number;
  private readonly defaultMaxReviewRounds: number;
  private readonly requireVerifiedReconcile: boolean;
  private readonly requireStrictEvidence: boolean;
  private readonly onBoardInvalidated?: BoardInvalidationListener;
  private suppressPersist = false;

  constructor(options: PcbGateRegistryOptions = {}) {
    this.persistPath = options.persistPath ? path.resolve(options.persistPath) : null;
    this.defaultMaxConcurrentLocal = Math.max(1, Math.floor(options.defaultMaxConcurrentLocal ?? 3));
    this.defaultMaxReviewRounds = Math.max(1, Math.floor(options.defaultMaxReviewRounds ?? 2));
    this.requireVerifiedReconcile = options.requireVerifiedReconcile ?? true;
    this.requireStrictEvidence = options.requireStrictEvidence ?? true;
    this.onBoardInvalidated = options.onBoardInvalidated;
    if (this.persistPath) {
      this.reloadFromDisk();
    }
  }

  private normalizeWs(ws?: string): string {
    const rawWs = String(ws ?? '').trim();
    return rawWs ? path.resolve(rawWs).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
  }

  /**
   * Resolve an existing partition for `identity` without breaking multi-board isolation:
   * 1. Exact key match (unless it is an untouched bare `ws=...|proj=|pcb=` placeholder while a
   *    single more-specific active partition exists for the exact same workspace).
   * 2. Legacy 8-hex-char `pcb_id` suffix alias match (same workspace & project, one is 8-char suffix of >=12-char full UUID).
   * 3. Bare workspace-only lookup (both `projectUuid` & `pcbUuid` omitted): resolve to the unique
   *    more-specific partition in that workspace if exactly one exists.
   */
  resolvePartition(identity: PcbBoardIdentity): {
    key: string;
    scheduler: PcbGateScheduler;
    upgradedFromSuffix?: boolean;
    upgradedFromBareWs?: boolean;
  } | undefined {
    const key = normalizeBoardPartitionKey(identity);
    const normWs = this.normalizeWs(identity.workspacePath);
    const reqProj = String(identity.projectUuid ?? '').trim();
    const reqPcb = String(identity.pcbUuid ?? '').trim();
    const isBareWsQuery = Boolean(normWs && !reqProj && !reqPcb);

    const exact = this.partitions.get(key);
    if (exact) {
      if (isBareWsQuery) {
        const snap = exact.getSnapshot();
        const isUntouchedPlaceholder =
          snap.phase === 'awaiting_brief' &&
          !snap.briefReady &&
          snap.boardRevision === null &&
          snap.historyCount === 0;
        if (isUntouchedPlaceholder) {
          const specificMatches = Array.from(this.partitions.entries()).filter(([, sched]) => {
            const sNormWs = this.normalizeWs(sched.identity.workspacePath);
            const hasSpecific = Boolean(sched.identity.projectUuid?.trim() || sched.identity.pcbUuid?.trim());
            return sNormWs === normWs && hasSpecific;
          });
          if (specificMatches.length === 1) {
            return { key: specificMatches[0][0], scheduler: specificMatches[0][1] };
          }
        }
      }
      return { key, scheduler: exact };
    }

    // Step 2: 8-hex-char suffix alias match for pcbUuid within same workspace (+ same projectUuid if both present)
    if (reqPcb) {
      const suffixMatches: Array<[string, PcbGateScheduler]> = [];
      for (const [k, sched] of this.partitions.entries()) {
        const sNormWs = this.normalizeWs(sched.identity.workspacePath);
        if (normWs !== sNormWs) continue;
        const sProj = String(sched.identity.projectUuid ?? '').trim();
        if (reqProj && sProj && reqProj !== sProj) continue;
        const sPcb = String(sched.identity.pcbUuid ?? '').trim();
        if (!sPcb) continue;
        if (isPcbUuidSuffixAlias(reqPcb, sPcb)) {
          suffixMatches.push([k, sched]);
        }
      }
      if (suffixMatches.length === 1) {
        const [matchedKey, sched] = suffixMatches[0];
        return { key: matchedKey, scheduler: sched, upgradedFromSuffix: true };
      }
    }

    // Step 3: Bare workspace lookup (no projectUuid & no pcbUuid provided) -> unique specific partition in same workspace
    if (isBareWsQuery) {
      const specificMatches = Array.from(this.partitions.entries()).filter(([, sched]) => {
        const sNormWs = this.normalizeWs(sched.identity.workspacePath);
        const hasSpecific = Boolean(sched.identity.projectUuid?.trim() || sched.identity.pcbUuid?.trim());
        return sNormWs === normWs && hasSpecific;
      });
      if (specificMatches.length === 1) {
        return { key: specificMatches[0][0], scheduler: specificMatches[0][1] };
      }
    }

    // Step 4: Specific (ws, proj, pcb) lookup when ONLY a bare workspace partition exists for `normWs`
    // (fixes split-brain deadlock when `eda_pcb_gate(mark_brief_ready)` runs before PCB UUID is known,
    // followed by `eda_pcb_floorplan_draft` resolving `scene.target` -> specific `(ws, proj, pcb)`!).
    if (!isBareWsQuery && normWs) {
      const bareKey = normalizeBoardPartitionKey({ workspacePath: identity.workspacePath });
      const bareSched = this.partitions.get(bareKey);
      if (bareSched) {
        const otherSpecificCount = Array.from(this.partitions.values()).filter((sched) => {
          const sNormWs = this.normalizeWs(sched.identity.workspacePath);
          const hasSpecific = Boolean(sched.identity.projectUuid?.trim() || sched.identity.pcbUuid?.trim());
          return sNormWs === normWs && hasSpecific;
        }).length;
        if (otherSpecificCount === 0) {
          return { key: bareKey, scheduler: bareSched, upgradedFromBareWs: true };
        }
      }
    }

    return undefined;
  }

  get(identity: PcbBoardIdentity): PcbGateScheduler | undefined {
    return this.resolvePartition(identity)?.scheduler;
  }

  getOrCreate(
    identity: PcbBoardIdentity,
    opts: Omit<PcbGateSchedulerOptions, 'identity' | 'onStateChange'> = {},
  ): PcbGateScheduler {
    const resolved = this.resolvePartition(identity);
    let sched = resolved?.scheduler;
    if (sched && resolved) {
      // If an existing 8-char suffix or bare-workspace partition is now accessed with the fuller
      // (projectUuid, pcbUuid), canonicalize & upgrade its key in place without losing gate phase!
      const incomingPcb = String(identity.pcbUuid ?? '').trim();
      const existingPcb = String(sched.identity.pcbUuid ?? '').trim();
      const incomingProj = String(identity.projectUuid ?? '').trim();
      const existingProj = String(sched.identity.projectUuid ?? '').trim();
      const shouldUpgradeKey =
        (resolved.upgradedFromSuffix &&
          ((incomingPcb.length > existingPcb.length && isPcbUuidSuffixAlias(incomingPcb, existingPcb)) ||
            (Boolean(incomingProj) && !existingProj))) ||
        (resolved.upgradedFromBareWs && Boolean(incomingProj || incomingPcb));
      if (shouldUpgradeKey) {
        if (incomingPcb && (resolved.upgradedFromBareWs || incomingPcb.length > existingPcb.length)) {
          sched.identity.pcbUuid = incomingPcb;
        }
        if (incomingProj && !existingProj) sched.identity.projectUuid = incomingProj;
        const nextKey = normalizeBoardPartitionKey(sched.identity);
        if (nextKey !== resolved.key && !this.partitions.has(nextKey)) {
          this.partitions.delete(resolved.key);
          this.partitions.set(nextKey, sched);
          this.persist();
        }
      }
    }
    const key = sched ? normalizeBoardPartitionKey(sched.identity) : normalizeBoardPartitionKey(identity);
    if (!sched) {
      sched = new PcbGateScheduler({
        maxConcurrentLocal: opts.maxConcurrentLocal ?? this.defaultMaxConcurrentLocal,
        maxReviewRounds: opts.maxReviewRounds ?? this.defaultMaxReviewRounds,
        identity,
        boardRevision: opts.boardRevision ?? identity.boardRevision,
        requireVerifiedReconcile: opts.requireVerifiedReconcile ?? this.requireVerifiedReconcile,
        requireStrictEvidence: opts.requireStrictEvidence ?? this.requireStrictEvidence,
        onBoardInvalidated: opts.onBoardInvalidated ?? this.onBoardInvalidated,
        onStateChange: () => this.persist(),
      });
      this.partitions.set(key, sched);
      this.persist();
    } else if (opts.boardRevision ?? identity.boardRevision) {
      const targetRev = (opts.boardRevision ?? identity.boardRevision)!.trim();
      if (targetRev && sched.getSnapshot().boardRevision === null) {
        sched.setBoardRevision(targetRev, { invalidateOnChange: false });
      }
    }
    return sched;
  }

  /** Resets ONLY the targeted board partition and IMMEDIATELY invalidates all in-flight tickets for that board! */
  resetBoard(
    identity: PcbBoardIdentity,
    opts: Omit<PcbGateSchedulerOptions, 'identity' | 'onStateChange'> = {},
  ): PcbGateScheduler {
    const key = normalizeBoardPartitionKey(identity);
    const fresh = new PcbGateScheduler({
      maxConcurrentLocal: opts.maxConcurrentLocal ?? this.defaultMaxConcurrentLocal,
      maxReviewRounds: opts.maxReviewRounds ?? this.defaultMaxReviewRounds,
      identity,
      boardRevision: opts.boardRevision ?? identity.boardRevision,
      requireVerifiedReconcile: opts.requireVerifiedReconcile ?? this.requireVerifiedReconcile,
      requireStrictEvidence: opts.requireStrictEvidence ?? this.requireStrictEvidence,
      onBoardInvalidated: opts.onBoardInvalidated ?? this.onBoardInvalidated,
      onStateChange: () => this.persist(),
    });
    this.partitions.set(key, fresh);
    // V2-P0-04: Synchronously revoke all in-flight preview/confirm tickets for this board!
    try {
      this.onBoardInvalidated?.(key, 'reset');
    } catch {
      /* callback isolation */
    }
    notifyBoardInvalidated(key, 'reset');
    this.persist();
    return fresh;
  }

  /** Verifies startup/runtime boardRevision for a board partition and invalidates stale state + tickets on change. */
  syncBoardRevision(
    identity: PcbBoardIdentity,
    boardRevision: string,
    opts: { invalidateOnChange?: boolean } = {},
  ) {
    const sched = this.getOrCreate(identity);
    return sched.setBoardRevision(boardRevision, opts);
  }

  /** V2-P0-03: Records authoritative verified workOrders hash for a board partition. */
  recordVerifiedWorkOrders(
    identity: PcbBoardIdentity,
    workOrders: ReadonlyArray<ModuleWorkOrder>,
    opts: { boardRevision?: string; source?: string } = {},
  ) {
    const sched = this.getOrCreate(identity);
    return sched.recordVerifiedWorkOrders(workOrders, {
      ...opts,
      boardRevision: opts.boardRevision ?? identity.boardRevision,
    });
  }

  /** Unified partitioned action runner with cross-checked boardRevision (V2-P0-02) and ticket revocation on reset/rev-change (V2-P0-04). */
  executeAction(
    identity: PcbBoardIdentity,
    action: string,
    body: Record<string, unknown> = {},
  ): { ok: boolean; partitionKey: string; actionResult: { ok: boolean; code?: string; error?: string; phase?: PcbGatePhase; [k: string]: unknown }; snapshot: ReturnType<PcbGateScheduler['getSnapshot']> } {
    const act = String(action ?? '').trim();
    const key = normalizeBoardPartitionKey(identity);
    const payload = (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
      ? body.payload
      : body) as Record<string, unknown>;
    const idObj =
      body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
        ? (body.identity as Record<string, unknown>)
        : undefined;
    const gateIdObj =
      body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
        ? (body.gateIdentity as Record<string, unknown>)
        : undefined;

    if (act === 'record_verified_workorders') {
      const existing = this.get(identity) ?? new PcbGateScheduler({ identity });
      return {
        ok: false,
        partitionKey: key,
        actionResult: {
          ok: false,
          code: 'forbidden_internal_action',
          phase: existing.getSnapshot().phase,
          error:
            '禁止从公开门禁接口调用内部动作 record_verified_workorders；工单核验摘要仅允许由服务端 /api/eda/pcb/floorplan/draft (lockable=true) 或 /api/eda/pcb/workorder/reconcile (status=passed) 内部登记',
        },
        snapshot: existing.getSnapshot(),
      };
    }

    if (act === 'sync_board_revision') {
      const targetRev = pickNonEmptyStr(
        body.newBoardRevision,
        payload.newBoardRevision,
        body.boardRevision,
        payload.boardRevision,
        idObj?.boardRevision,
        gateIdObj?.boardRevision,
        identity.boardRevision,
      );
      const sched = this.getOrCreate(identity);
      if (!targetRev) {
        return {
          ok: false,
          partitionKey: key,
          actionResult: { ok: false, error: 'sync_board_revision 缺少目标 boardRevision' },
          snapshot: sched.getSnapshot(),
        };
      }
      // V2-P0-02: Always invalidate stale locks/passed state/tickets on board revision change — NEVER honor invalidateOnChange=false!
      const syncRes = sched.setBoardRevision(targetRev);
      return {
        ok: true,
        partitionKey: normalizeBoardPartitionKey(sched.identity),
        actionResult: { ok: true, ...syncRes },
        snapshot: sched.getSnapshot(),
      };
    }

    const revResolved = resolveAndVerifyBoardRevisionInput({
      top: body.boardRevision,
      identity: idObj?.boardRevision,
      gateIdentity: gateIdObj?.boardRevision,
      payload: payload === body ? undefined : payload.boardRevision,
      argIdentity: identity,
    });
    if (!revResolved.ok) {
      const existing = this.get(identity) ?? new PcbGateScheduler({ identity });
      return {
        ok: false,
        partitionKey: key,
        actionResult: { ok: false, code: revResolved.code, phase: existing.getSnapshot().phase, error: revResolved.error },
        snapshot: existing.getSnapshot(),
      };
    }

    if (act === 'reset') {
      const fresh = this.resetBoard(identity, { boardRevision: revResolved.boardRevision });
      return {
        ok: true,
        partitionKey: key,
        actionResult: { ok: true, reset: true, partitionKey: key },
        snapshot: fresh.getSnapshot(),
      };
    }

    const sched = this.getOrCreate(identity);
    const resolvedKey = normalizeBoardPartitionKey(sched.identity);
    const mergedBody: Record<string, unknown> =
      revResolved.boardRevision !== undefined
        ? { ...body, boardRevision: revResolved.boardRevision }
        : body;
    const res = sched.executeAction(act, mergedBody) as { ok: boolean; code?: string; error?: string; phase?: PcbGatePhase; [k: string]: unknown };
    return {
      ok: Boolean(res.ok),
      partitionKey: resolvedKey,
      actionResult: res,
      snapshot: sched.getSnapshot(),
    };
  }

  listPartitions(): Array<{
    partitionKey: string;
    identity: PcbBoardIdentity;
    phase: PcbGatePhase;
    boardRevision: string | null;
  }> {
    return Array.from(this.partitions.entries()).map(([partitionKey, sched]) => {
      const snap = sched.getSnapshot();
      return {
        partitionKey,
        identity: snap.identity,
        phase: snap.phase,
        boardRevision: snap.boardRevision,
      };
    });
  }

  persist(): void {
    if (!this.persistPath || this.suppressPersist) return;
    const payload: PersistedRegistryFile = {
      schemaVersion: 'pcb-gate-registry/v1',
      savedAt: new Date().toISOString(),
      partitions: {},
    };
    for (const [key, sched] of this.partitions.entries()) {
      payload.partitions[key] = sched.exportState();
    }
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const tmpPath = `${this.persistPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.persistPath);
  }

  reloadFromDisk(): { loadedCount: number; skippedCount: number } {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) {
      return { loadedCount: 0, skippedCount: 0 };
    }
    this.suppressPersist = true;
    let loadedCount = 0;
    let skippedCount = 0;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedRegistryFile>;
      if (parsed?.schemaVersion !== 'pcb-gate-registry/v1' || !parsed.partitions || typeof parsed.partitions !== 'object') {
        return { loadedCount: 0, skippedCount: 0 };
      }
      this.partitions.clear();
      for (const [key, state] of Object.entries(parsed.partitions)) {
        try {
          const sched = PcbGateScheduler.fromSerializedState(state, {
            onStateChange: () => this.persist(),
            requireVerifiedReconcile: this.requireVerifiedReconcile,
            requireStrictEvidence: this.requireStrictEvidence,
            onBoardInvalidated: this.onBoardInvalidated,
          });
          this.partitions.set(key, sched);
          loadedCount += 1;
        } catch {
          skippedCount += 1;
        }
      }

      // Collapse any legacy 8-hex-char suffix duplicate partition into its full-UUID sibling in the same workspace
      // so restarted daemons never carry split-brain duplicates from prior releases.
      const phaseRank: Record<PcbGatePhase, number> = {
        awaiting_brief: 0,
        p1_ready: 1,
        p1_floorplan: 2,
        p2_local_layout: 3,
        p3_trunk_routing: 4,
        p4_review: 5,
        awaiting_user_redispatch_confirm: 6,
        manual_intervention_required: 6,
        passed: 7,
      };
      let deduplicated = false;
      const keysSnap = Array.from(this.partitions.keys());
      for (const shortKey of keysSnap) {
        const shortSched = this.partitions.get(shortKey);
        if (!shortSched) continue;
        const shortPcb = String(shortSched.identity.pcbUuid ?? '').trim();
        if (shortPcb.length !== 8 || !/^[0-9a-f]+$/i.test(shortPcb)) continue;
        const shortWs = this.normalizeWs(shortSched.identity.workspacePath);
        const shortProj = String(shortSched.identity.projectUuid ?? '').trim();
        const fullSibling = Array.from(this.partitions.entries()).find(([fk, fsSched]) => {
          if (fk === shortKey) return false;
          if (this.normalizeWs(fsSched.identity.workspacePath) !== shortWs) return false;
          const fProj = String(fsSched.identity.projectUuid ?? '').trim();
          if (shortProj && fProj && shortProj !== fProj) return false;
          const fPcb = String(fsSched.identity.pcbUuid ?? '').trim();
          return fPcb.length >= 12 && isPcbUuidSuffixAlias(shortPcb, fPcb);
        });
        if (!fullSibling) continue;
        const [fullKey, fullSched] = fullSibling;
        const shortSnap = shortSched.getSnapshot();
        const fullSnap = fullSched.getSnapshot();
        const shortBetter =
          phaseRank[shortSnap.phase] > phaseRank[fullSnap.phase] ||
          (phaseRank[shortSnap.phase] === phaseRank[fullSnap.phase] &&
            shortSnap.historyCount > fullSnap.historyCount);
        if (shortBetter) {
          shortSched.identity.pcbUuid = fullSched.identity.pcbUuid;
          if (!shortSched.identity.projectUuid && fullSched.identity.projectUuid) {
            shortSched.identity.projectUuid = fullSched.identity.projectUuid;
          }
          this.partitions.set(fullKey, shortSched);
        }
        this.partitions.delete(shortKey);
        deduplicated = true;
      }
      if (deduplicated) {
        this.suppressPersist = false;
        this.persist();
        this.suppressPersist = true;
      }
    } catch {
      /* corrupted file treated as empty on startup */
    } finally {
      this.suppressPersist = false;
    }
    return { loadedCount, skippedCount };
  }
}
