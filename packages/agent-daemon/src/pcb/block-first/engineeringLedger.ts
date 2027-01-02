/**
 * Unified PCB Engineering State Ledger (`.eda-agent/pcb-engineering-state.json`).
 *
 * Bridges Stage 1 (`blockDelivery`), Stage 2 (`sandboxController` / `packBlocks`),
 * Landing (`pcb_review`), and Stage 3 (`routingController`) so that:
 *   1. Stage 1 deferred local branches & `must_local` promises become explicit tracked debt.
 *   2. Stage 2 winning `layout_fingerprint`, `order_mode`, staged checkpoints (`power_done` /
 *      `cross_block` / `intra_block`), and `<=4000`-op `delivery_batches` hand off cleanly to Stage 3.
 *   3. Stage 3 tracks EXACT closed endpoint pairs (not just total ratline counts), catching silent
 *      drift where total opens stay at 3 while the open nets silently swap (`SUt1/HHu1` -> `TM_MMU2/TM1_HRC20`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EffectiveDesignRules } from '../designRules.js';
import type {
  BlockDelivery,
  DeferredBranchSpec,
  ModuleDeliveryStage,
} from './blockDelivery.js';
import type { JointCheckpointStage } from './jointCheckpoint.js';
import type { PackConnection } from './packConnectivity.js';
import type { measureRouting } from './routingMetrics.js';

export const PCB_ENGINEERING_LEDGER_REL = '.eda-agent/pcb-engineering-state.json';

export interface DeliveryBatchSpec {
  batch_index: number;
  stage: JointCheckpointStage;
  checkpoint_id?: string;
  ops: number;
  max_ops: number;
  valid_offline: boolean;
  retained_connections: number;
  board_open_after: number;
  requires_live_readback_before_next: true;
  summary: string;
}

export interface LedgerBlockEntry {
  blockId: string;
  stage: ModuleDeliveryStage;
  must_local_pct: number;
  prefer_local_pct: number;
  rule_violations: number;
  exit_status: 'sufficient' | 'tight' | 'insufficient';
  outlier_refs: string[];
  must_local_verified: PackConnection[];
  deferred_branches: DeferredBranchSpec[];
  updated_at: string;
}

export interface LedgerSandboxState {
  control_id?: string;
  stage: JointCheckpointStage;
  layout_fingerprint?: string;
  order_mode?: 'signal_first' | 'power_first';
  power_checkpoint_id?: string;
  best_checkpoint_id?: string;
  power_full_open?: number;
  return_evidence_level?: string;
  board_open?: number;
  bottleneck_blocks?: string[];
  delivery_batches?: DeliveryBatchSpec[];
  updated_at: string;
}

export interface EndpointDriftHit {
  net: string;
  pins: string[];
  is_must_local: boolean;
}

export interface LedgerLiveState {
  /** Snapshot of concrete connected non-GND pad subgroups (`{ net, pins }`) observed on live board. */
  closed_endpoints: PackConnection[];
  last_reopened_endpoints?: EndpointDriftHit[];
  last_strategy?: string;
  updated_at: string;
}

export interface EngineeringLedger {
  version: 1;
  updated_at: string;
  rules_digest?: string;
  effective_rules?: {
    minTrackWidthMm: number;
    minViaHoleMm: number;
    minViaDiameterMm: number;
    minClearanceMm: number;
    hasEditorRules: boolean;
  };
  blocks: Record<string, LedgerBlockEntry>;
  sandbox?: LedgerSandboxState;
  live?: LedgerLiveState;
}

function emptyLedger(): EngineeringLedger {
  return {
    version: 1,
    updated_at: new Date().toISOString(),
    blocks: {},
  };
}

function ledgerPath(workspaceDir: string): string {
  return path.join(workspaceDir, PCB_ENGINEERING_LEDGER_REL);
}

export function readEngineeringLedger(workspaceDir?: string): EngineeringLedger {
  if (!workspaceDir) return emptyLedger();
  try {
    const file = ledgerPath(workspaceDir);
    if (!fs.existsSync(file)) return emptyLedger();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<EngineeringLedger>;
    if (!raw || typeof raw !== 'object') return emptyLedger();
    return {
      version: 1,
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
      ...(raw.rules_digest ? { rules_digest: raw.rules_digest } : {}),
      ...(raw.effective_rules ? { effective_rules: raw.effective_rules } : {}),
      blocks: raw.blocks && typeof raw.blocks === 'object' ? raw.blocks : {},
      ...(raw.sandbox ? { sandbox: raw.sandbox } : {}),
      ...(raw.live ? { live: raw.live } : {}),
    };
  } catch {
    return emptyLedger();
  }
}

export function writeEngineeringLedger(workspaceDir: string | undefined, ledger: EngineeringLedger): void {
  if (!workspaceDir) return;
  try {
    const dest = ledgerPath(workspaceDir);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = `${dest}.${crypto.randomUUID()}.tmp`;
    const payload: EngineeringLedger = { ...ledger, version: 1, updated_at: new Date().toISOString() };
    try {
      const serialized = JSON.stringify(payload, null, 2);
      fs.writeFileSync(temp, serialized, 'utf8');
      try {
        fs.renameSync(temp, dest);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          fs.writeFileSync(dest, serialized, 'utf8');
        } else {
          throw err;
        }
      }
    } finally {
      if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    }
  } catch {
    // Best-effort ledger persistence; never block read-only or sandbox operations.
  }
}

function attachRules(ledger: EngineeringLedger, rules?: EffectiveDesignRules | null): EngineeringLedger {
  if (!rules) return ledger;
  return {
    ...ledger,
    rules_digest: rules.rulesDigest,
    effective_rules: {
      minTrackWidthMm: rules.minTrackWidthMm,
      minViaHoleMm: rules.minViaHoleMm,
      minViaDiameterMm: rules.minViaDiameterMm,
      minClearanceMm: rules.minClearanceMm,
      hasEditorRules: rules.hasEditorRules,
    },
  };
}

export function recordBlockDeliveryInLedger(
  workspaceDir: string | undefined,
  blockId: string,
  delivery: BlockDelivery,
  rules?: EffectiveDesignRules | null,
): EngineeringLedger {
  const prev = attachRules(readEngineeringLedger(workspaceDir), rules);
  const entry: LedgerBlockEntry = {
    blockId,
    stage: delivery.stage,
    must_local_pct: delivery.metrics.must_local_pct,
    prefer_local_pct: delivery.metrics.prefer_local_pct,
    rule_violations: delivery.rule_violations.length,
    exit_status: delivery.exit_channel_audit.status,
    outlier_refs: delivery.outlier_refs,
    must_local_verified: delivery.must_local_groups.verified,
    deferred_branches: delivery.deferred_branches,
    updated_at: new Date().toISOString(),
  };
  const next: EngineeringLedger = {
    ...prev,
    blocks: { ...prev.blocks, [blockId]: entry },
  };
  writeEngineeringLedger(workspaceDir, next);
  return next;
}

export function recordSandboxProgressInLedger(
  workspaceDir: string | undefined,
  update: Omit<LedgerSandboxState, 'updated_at'>,
  rules?: EffectiveDesignRules | null,
): EngineeringLedger {
  const prev = attachRules(readEngineeringLedger(workspaceDir), rules);
  const next: EngineeringLedger = {
    ...prev,
    sandbox: {
      ...prev.sandbox,
      ...update,
      updated_at: new Date().toISOString(),
    },
  };
  writeEngineeringLedger(workspaceDir, next);
  return next;
}

export interface IntraBlockDebtSummary {
  total_deferred_connections: number;
  must_local_open_count: number;
  by_block: Array<{
    blockId: string;
    stage: ModuleDeliveryStage;
    open_connections: number;
    must_local_open: number;
    nets: string[];
    outlier_refs: string[];
  }>;
}

export function summarizeIntraBlockDebt(ledger: EngineeringLedger): IntraBlockDebtSummary {
  const by_block: IntraBlockDebtSummary['by_block'] = [];
  let total = 0;
  let mustOpenTotal = 0;
  for (const [blockId, b] of Object.entries(ledger.blocks).sort((a, b) => a[0].localeCompare(b[0]))) {
    const intra = (b.deferred_branches ?? []).filter(
      (d) => d.owner_stage === 'stage3_intra_block' || d.responsibility === 'must_local',
    );
    const conns = intra.reduce((s, d) => s + Math.max(0, d.open_connections), 0);
    const mustOpen = intra.filter((d) => d.responsibility === 'must_local').length;
    total += conns;
    mustOpenTotal += mustOpen;
    if (conns > 0 || b.outlier_refs.length > 0 || b.stage !== 'local_routing_complete') {
      by_block.push({
        blockId,
        stage: b.stage,
        open_connections: conns,
        must_local_open: mustOpen,
        nets: [...new Set(intra.map((d) => d.net))].sort(),
        outlier_refs: b.outlier_refs ?? [],
      });
    }
  }
  by_block.sort((a, b) => b.open_connections - a.open_connections || a.blockId.localeCompare(b.blockId));
  return { total_deferred_connections: total, must_local_open_count: mustOpenTotal, by_block };
}

/**
 * Compare currently connected non-GND pad subgroups against previously closed endpoints
 * and all blocks' `must_local_verified` promises. Detects silent endpoint drift even when
 * the aggregate open ratline count stays flat (e.g., 3 -> 3 while `SUt1/HHu1` reopens).
 */
export function observeLiveEndpointDrift(
  workspaceDir: string | undefined,
  measured: ReturnType<typeof measureRouting>,
  opts?: { persist?: boolean; strategy?: string; rules?: EffectiveDesignRules | null },
): {
  reopened_endpoints: EndpointDriftHit[];
  closed_count: number;
  must_local_broken_count: number;
} {
  const ledger = attachRules(readEngineeringLedger(workspaceDir), opts?.rules);
  const currentIslands = measured.padIslands;
  if (!currentIslands) {
    return { reopened_endpoints: [], closed_count: 0, must_local_broken_count: 0 };
  }

  const pinIslandByNet = new Map<string, Map<string, number>>();
  const currentClosed: PackConnection[] = [];
  for (const [net, groups] of currentIslands) {
    const m = new Map<string, number>();
    groups.forEach((grp, idx) => {
      grp.forEach((p) => m.set(p.name, idx));
      if (grp.length >= 2) {
        currentClosed.push({ net, pins: grp.map((p) => p.name).sort() });
      }
    });
    pinIslandByNet.set(net, m);
  }

  const isGroupClosed = (g: PackConnection): boolean => {
    if (g.pins.length < 2) return true;
    const m = pinIslandByNet.get(g.net);
    if (!m) return false;
    const first = m.get(g.pins[0]);
    if (first === undefined) return false;
    return g.pins.every((p) => m.get(p) === first);
  };

  // Check all blocks' `must_local_verified` promises + previously observed live closed groups
  const mustLocalSet = new Set<string>();
  const mustLocalGroups: PackConnection[] = [];
  for (const blk of Object.values(ledger.blocks)) {
    for (const g of blk.must_local_verified ?? []) {
      const k = `${g.net}\0${[...g.pins].sort().join(',')}`;
      if (!mustLocalSet.has(k)) {
        mustLocalSet.add(k);
        mustLocalGroups.push(g);
      }
    }
  }

  const prevClosed = ledger.live?.closed_endpoints ?? [];
  const reopened: EndpointDriftHit[] = [];
  const seenReopened = new Set<string>();
  const pushReopened = (g: PackConnection, isMust: boolean) => {
    const k = `${g.net}\0${[...g.pins].sort().join(',')}`;
    if (seenReopened.has(k)) return;
    seenReopened.add(k);
    reopened.push({ net: g.net, pins: g.pins, is_must_local: isMust });
  };

  for (const g of mustLocalGroups) {
    if (!isGroupClosed(g)) pushReopened(g, true);
  }
  for (const g of prevClosed) {
    const k = `${g.net}\0${[...g.pins].sort().join(',')}`;
    if (!isGroupClosed(g)) pushReopened(g, mustLocalSet.has(k));
  }

  if (opts?.persist !== false && workspaceDir) {
    const next: EngineeringLedger = {
      ...ledger,
      live: {
        closed_endpoints: currentClosed.slice(0, 600),
        ...(reopened.length ? { last_reopened_endpoints: reopened.slice(0, 24) } : {}),
        ...(opts?.strategy ? { last_strategy: opts.strategy } : {}),
        updated_at: new Date().toISOString(),
      },
    };
    writeEngineeringLedger(workspaceDir, next);
  }

  return {
    reopened_endpoints: reopened,
    closed_count: currentClosed.length,
    must_local_broken_count: reopened.filter((r) => r.is_must_local).length,
  };
}
