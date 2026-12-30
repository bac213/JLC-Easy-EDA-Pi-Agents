import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const OPS_LEDGER_SCHEMA = 'eda-ops-ledger/v1' as const;
export const GENESIS_HASH = 'GENESIS' as const;

export type OpsLedgerCategory =
  | 'sch_write'
  | 'sch_verify'
  | 'lib_build'
  | 'pcb_sandbox'
  | 'pcb_land'
  | 'pcb_micro'
  | 'pcb_verify'
  | 'workflow'
  | 'knowledge'
  | 'other';

export interface OpsLedgerEntry {
  schema: 'eda-ops-ledger/v1';
  seq: number;
  ts: string;
  trace_id: string;
  session_id: string | null;
  role: string | null;
  module_id: string | null;
  dispatch_epoch: number | null;
  method: string;
  endpoint: string;
  category: OpsLedgerCategory;
  mutating: boolean;
  status: number;
  ok: boolean;
  duration_ms: number;
  request: unknown;
  response_summary: Record<string, unknown>;
  response_sha256: string;
  prev_hash: string;
  entry_hash: string;
}

export interface OpsLedgerAppendInput {
  ts?: string;
  trace_id?: string;
  session_id?: string | null;
  role?: string | null;
  module_id?: string | null;
  dispatch_epoch?: number | null;
  method: string;
  endpoint: string;
  category: OpsLedgerCategory;
  mutating: boolean;
  status: number;
  ok: boolean;
  duration_ms: number;
  request?: unknown;
  response_summary?: Record<string, unknown>;
  response_sha256: string;
}

export interface EndpointClassification {
  track: boolean;
  category: OpsLedgerCategory;
  mutating: boolean;
}

export interface SanitizeForAuditOptions {
  maxDepth?: number;
  maxArrayItems?: number;
  isRequest?: boolean;
}

export interface OpsLedgerVerificationResult {
  valid: boolean;
  total_entries: number;
  last_seq: number;
  head_hash: string;
  broken_seq: number | null;
  broken_line: number | null;
  error: string | null;
}

export interface ReadOpsLedgerOptions {
  verify?: boolean;
  limit?: number;
  sessionId?: string;
  mutatingOnly?: boolean;
  since?: string | number;
}

export interface ReadOpsLedgerResult {
  ledger_path: string;
  exists: boolean;
  verification: OpsLedgerVerificationResult | null;
  total: number;
  entries: OpsLedgerEntry[];
}

export interface WorkspaceOpsLedgerOptions {
  defaultWorkspaceDir: string;
}

export interface WorkspaceOpsLedger {
  getLedgerPath(workspaceDir?: string): string;
  append(workspaceDir: string | undefined | null, record: OpsLedgerAppendInput): Promise<OpsLedgerEntry | null>;
  flushAll(): Promise<void>;
  readLedger(workspaceDir?: string | null, opts?: ReadOpsLedgerOptions): Promise<ReadOpsLedgerResult>;
}

const SECRET_KEY_RE =
  /(?:secret|token|api[_-]?key|authorization|password|passwd|cookie|credential|private[_-]?key)/i;

const MAX_DATA_URI_LENGTH = 512;
const MAX_PLAIN_STRING_LENGTH = 32768;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_ARRAY_ITEMS = 500;
const REPLAY_MAX_ARRAY_ITEMS = 2000;

const REPLAY_CRITICAL_ARRAY_KEYS = new Set([
  'placements',
  'components',
  'parts',
  'wires',
  'connections',
  'nets',
  'pins',
  'tracks',
  'traces',
  'vias',
  'routes',
  'ops',
  'patches',
  'blocks',
  'moves',
  'edits',
  'primitives',
  'pads',
  'footprints',
  'segments',
  'pours',
  'polygons',
  'obstacles',
  'keepouts',
  'net_rules',
  'constraints',
  'items',
]);

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  const hash = crypto.createHash('sha256');
  if (typeof input === 'string') {
    hash.update(input, 'utf8');
  } else {
    hash.update(input);
  }
  return hash.digest('hex');
}

export function getOpsLedgerPath(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), '.eda-agent', 'history', 'ops-ledger.jsonl');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deterministic JSON serialization:
 * - Plain objects: sort keys lexicographically (`a < b ? -1 : a > b ? 1 : 0`), omit keys with `value === undefined`
 * - Arrays: preserve order (converting `undefined` items to `null` like JSON.stringify)
 * - Primitives: JSON.stringify(value)
 */
export function canonicalJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    return 'null';
  }
  if (Array.isArray(value)) {
    const parts: string[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        parts[i] = 'null';
      } else {
        parts[i] = canonicalJson(item);
      }
    }
    return `[${parts.join(',')}]`;
  }
  if (typeof value === 'object') {
    const maybeToJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      return canonicalJson((maybeToJson as () => unknown).call(value));
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
        continue;
      }
      parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function computeEntryHash(
  prevHash: string,
  payloadWithoutEntryHash: Omit<OpsLedgerEntry, 'entry_hash'>,
): string {
  return crypto
    .createHash('sha256')
    .update(`${prevHash}\n${canonicalJson(payloadWithoutEntryHash)}`, 'utf8')
    .digest('hex');
}

function sanitizeString(s: string): unknown {
  const prefix = s.slice(0, 32).toLowerCase();
  const isDataBlob =
    (prefix.startsWith('data:image/') || prefix.startsWith('data:application/pdf')) &&
    s.length > MAX_DATA_URI_LENGTH;
  if (isDataBlob || s.length > MAX_PLAIN_STRING_LENGTH) {
    return {
      __omitted_blob: true,
      bytes: Buffer.byteLength(s, 'utf8'),
      sha256: sha256Hex(s),
      preview: s.slice(0, 120),
    };
  }
  return s;
}

export function sanitizeForAudit(value: unknown, options?: SanitizeForAuditOptions): unknown {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const baseArrayCap =
    options?.maxArrayItems ??
    (options?.isRequest ? REPLAY_MAX_ARRAY_ITEMS : DEFAULT_MAX_ARRAY_ITEMS);
  const seen = new Set<object>();

  const walk = (val: unknown, depth: number, parentKey?: string): unknown => {
    if (val === null || val === undefined) {
      return val;
    }
    const t = typeof val;
    if (t === 'string') {
      return sanitizeString(val as string);
    }
    if (t === 'boolean') {
      return val;
    }
    if (t === 'number') {
      return Number.isFinite(val as number) ? val : null;
    }
    if (t === 'bigint') {
      return (val as bigint).toString();
    }
    if (t === 'function' || t === 'symbol') {
      return undefined;
    }
    if (val instanceof Date) {
      return Number.isFinite(val.getTime()) ? val.toISOString() : null;
    }
    if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
      return {
        __omitted_blob: true,
        bytes: val.byteLength,
        sha256: sha256Hex(val),
        preview: '[binary]',
      };
    }
    if (val instanceof Error) {
      return {
        name: val.name,
        message: sanitizeString(val.message),
      };
    }

    if (depth > maxDepth) {
      return '[MAX_DEPTH]';
    }

    const objRef = val as object;
    if (seen.has(objRef)) {
      return '[CIRCULAR]';
    }
    seen.add(objRef);
    try {
      if (Array.isArray(val)) {
        const cap =
          options?.maxArrayItems !== undefined
            ? options.maxArrayItems
            : parentKey && REPLAY_CRITICAL_ARRAY_KEYS.has(parentKey)
              ? Math.max(baseArrayCap, REPLAY_MAX_ARRAY_ITEMS)
              : baseArrayCap;
        const limit = Math.min(val.length, cap);
        const out: unknown[] = new Array(limit);
        for (let i = 0; i < limit; i += 1) {
          const item = val[i];
          if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
            out[i] = null;
          } else {
            out[i] = walk(item, depth + 1);
          }
        }
        if (val.length > cap) {
          out.push({ __truncated_items: val.length - cap });
        }
        return out;
      }

      const source = val as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(source)) {
        const v = source[k];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
          continue;
        }
        if (SECRET_KEY_RE.test(k)) {
          out[k] = '[REDACTED]';
        } else {
          out[k] = walk(v, depth + 1, k);
        }
      }
      return out;
    } finally {
      seen.delete(objRef);
    }
  };

  return walk(value, 0);
}

const IGNORED_ENDPOINTS = new Set([
  '/health',
  '/api/agent/identity/register',
  '/api/agent/identity/revoke',
  '/api/agent/whoami',
  '/api/eda/audit/ledger',
  '/api/eda/projects',
  '/api/eda/status',
  '/api/eda/environment',
  '/api/eda/pcb/layout-session',
  '/api/eda/pcb/overview',
  '/api/eda/pcb/proposals',
  '/api/eda/pcb/ticket-context',
  '/api/eda/eprj3/tree',
  '/api/eda/eprj3/file',
  '/api/parts/catalog',
]);

const IGNORED_GET_ENDPOINTS = new Set([
  '/api/eda/pcb/workflow-status',
  '/api/eda/eprj3/git',
  '/api/eda/worktrees',
  '/api/memory/parts',
  '/api/memory/stats',
  '/api/memory/unified-reindex/status',
  '/api/memory/catalog-reindex/status',
  '/api/eda/pcb/rust-core/status',
  '/api/eda/neural/status',
  '/api/eda/pcb/gate/status',
  '/api/eda/pcb/brief',
  '/api/eda/pcb/constraints',
  '/api/eda/migration/state',
  '/api/eda/migration/merge',
]);

const IGNORED_READONLY_POST_ENDPOINTS = new Set([
  '/api/eda/cli/doc',
  '/api/eda/replay/snapshot',
  '/api/eda/pcb/handoff/scan',
  '/api/eda/pcb/inspect-selection',
  '/api/eda/pcb/preview-copper',
  '/api/eda/pcb/voxel-map',
  '/api/eda/pcb/topology-matrix',
  '/api/eda/pcb/module-digests/load',
  '/api/eda/pcb/tools/search',
  '/api/eda/pcb/tools/spec',
  '/api/eda/inspect/overview',
  '/api/eda/inspect/schematic',
  '/api/eda/inspect/pins',
  '/api/knowledge/modules/search',
  '/api/knowledge/lessons/search',
  '/api/knowledge/schemes/search',
  '/api/knowledge/dispatch-recall',
  '/api/memory/parts/search',
]);

const SCH_WRITE_ENDPOINTS = new Set([
  '/api/eda/sch/place',
  '/api/eda/sch/connect',
  '/api/eda/sch/edit',
  '/api/eda/sch/tidy',
  '/api/eda/sch/sheet',
  '/api/eda/sch/write',
  '/api/eda/sch/import',
  '/api/eda/sch/ensure-page',
  '/api/eda/sch/block-commit',
  '/api/eda/sch/block-sandbox',
]);

const SCH_VERIFY_ENDPOINTS = new Set([
  '/api/eda/sch/audit',
  '/api/eda/sch/drc',
  '/api/eda/drc',
  '/api/eda/sch/electrical-verify',
  '/api/eda/sch/verify',
  '/api/eda/sch/render',
  '/api/eda/inspect/drc',
  '/api/eda/inspect/netlist',
  '/api/eda/inspect/render',
  '/api/eda/inspect/verify',
]);

const PCB_VERIFY_ENDPOINTS = new Set([
  '/api/eda/pcb/dfm',
  '/api/eda/pcb/simulate',
  '/api/eda/pcb/audit',
  '/api/eda/pcb/full-audit',
  '/api/eda/pcb/drc',
  '/api/eda/pcb/ratlines',
  '/api/eda/pcb/screenshot',
  '/api/eda/pcb/workorder/reconcile',
]);

const PCB_SANDBOX_EXACT_ENDPOINTS = new Set([
  '/api/eda/pcb/review-staged',
  '/api/eda/pcb/trial-edit',
  '/api/eda/pcb/floorplan/preview',
  '/api/eda/pcb/floorplan/draft',
  '/api/eda/pcb/trunk-route/preview',
  '/api/eda/pcb/passive-array/plan',
  '/api/eda/pcb/voxel-plan',
]);

const PCB_LAYOUT_SANDBOX_ACTIONS = new Set([
  'dry_run',
  'preview',
  'stage',
  'plan',
  'adoptProposal',
]);

export function classifyApiEndpoint(
  method: string,
  endpoint: string,
  body?: Record<string, unknown>,
): EndpointClassification {
  const m = (method || 'GET').toUpperCase();
  const rawPath = (endpoint || '').split('?')[0];
  const ep = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const isWriteMethod = m === 'POST' || m === 'PATCH' || m === 'DELETE' || m === 'PUT';

  // 1. Noisy read-only polls & auth endpoints -> track: false
  if (
    IGNORED_ENDPOINTS.has(ep) ||
    ep.startsWith('/api/parts/catalog/') ||
    (m === 'GET' && IGNORED_GET_ENDPOINTS.has(ep)) ||
    (m === 'GET' && (ep.startsWith('/api/knowledge/') || ep.startsWith('/api/memory/'))) ||
    (m === 'POST' && IGNORED_READONLY_POST_ENDPOINTS.has(ep))
  ) {
    return { track: false, category: 'other', mutating: false };
  }

  // 2. SCH write
  if (SCH_WRITE_ENDPOINTS.has(ep)) {
    const isDryRun =
      m === 'GET' ||
      ep === '/api/eda/sch/block-sandbox' ||
      body?.block_action === 'sandbox' ||
      body?.dry_run === true ||
      body?.preview_only === true;
    return { track: true, category: 'sch_write', mutating: !isDryRun };
  }

  // 3. SCH verify
  if (
    SCH_VERIFY_ENDPOINTS.has(ep) ||
    ep.startsWith('/api/eda/drc/') ||
    ep.startsWith('/api/eda/sch/electrical')
  ) {
    return { track: true, category: 'sch_verify', mutating: false };
  }

  // 4. Library build
  if (ep.startsWith('/api/eda/lib/')) {
    return { track: true, category: 'lib_build', mutating: m !== 'GET' && m !== 'HEAD' };
  }

  // 5. PCB sandbox
  if (
    ep.startsWith('/api/eda/pcb/block') ||
    ep.startsWith('/api/eda/pcb/pack') ||
    ep.startsWith('/api/eda/pcb/stage') ||
    PCB_SANDBOX_EXACT_ENDPOINTS.has(ep)
  ) {
    return { track: true, category: 'pcb_sandbox', mutating: false };
  }

  if (ep === '/api/eda/pcb/layout') {
    const action = typeof body?.action === 'string' ? body.action.trim() : '';
    const isSandbox =
      m === 'GET' ||
      body?.dry_run === true ||
      body?.preview_only === true ||
      body?.stage === true ||
      PCB_LAYOUT_SANDBOX_ACTIONS.has(action);
    if (isSandbox) {
      return { track: true, category: 'pcb_sandbox', mutating: false };
    }
    return { track: true, category: 'pcb_land', mutating: true };
  }

  // 6. PCB land
  if (ep === '/api/eda/pcb/patch') {
    const action = typeof body?.action === 'string' ? body.action.trim() : '';
    if (action === 'apply' || action === 'undo') {
      return { track: true, category: 'pcb_land', mutating: true };
    }
    if (
      action === 'review_staged' ||
      action === 'export' ||
      action === 'list_staged' ||
      action === 'list_undo' ||
      action === 'breaker_status'
    ) {
      return { track: true, category: 'pcb_verify', mutating: false };
    }
    if (action === 'dry_run' || action === 'stage' || action === 'preview' || action === '') {
      return { track: true, category: 'pcb_sandbox', mutating: false };
    }
    return { track: true, category: 'pcb_land', mutating: false };
  }

  if (
    ep === '/api/eda/pcb/board-outline' ||
    ep === '/api/eda/pcb/floorplan/save' ||
    ep === '/api/eda/pcb/handoff/save'
  ) {
    const isDryRun = body?.dry_run === true || body?.preview_only === true;
    return { track: true, category: 'pcb_land', mutating: !isDryRun };
  }

  // 7. PCB micro
  if (ep === '/api/eda/pcb/tools/run') {
    const mutating =
      body?.apply === true ||
      body?.mode === 'cli_script' ||
      body?.tool_id === 'cli.import_changes';
    return { track: true, category: 'pcb_micro', mutating };
  }

  if (ep === '/api/eda/pcb/tools/save') {
    return { track: true, category: 'pcb_micro', mutating: true };
  }

  if (ep === '/api/eda/pcb/constraints') {
    return {
      track: true,
      category: 'pcb_micro',
      mutating: isWriteMethod && body?.action !== 'read',
    };
  }

  // 8. PCB verify
  if (PCB_VERIFY_ENDPOINTS.has(ep)) {
    return { track: true, category: 'pcb_verify', mutating: false };
  }

  // 9. Workflow
  if (ep.startsWith('/api/workflow/')) {
    return { track: true, category: 'workflow', mutating: m !== 'GET' && m !== 'HEAD' };
  }

  // 10. Knowledge / memory mutations
  if ((ep.startsWith('/api/knowledge/') || ep.startsWith('/api/memory/')) && isWriteMethod) {
    return { track: true, category: 'knowledge', mutating: true };
  }

  // 11. Any other mutating /api/eda/* endpoint
  if (ep.startsWith('/api/eda/') && (m === 'POST' || m === 'PATCH' || m === 'DELETE')) {
    return { track: true, category: 'other', mutating: true };
  }

  return { track: false, category: 'other', mutating: false };
}

function truncateString(s: string, maxLen: number): string {
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function pickShallowScalarCounts(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: Record<string, unknown> = {};
  let added = 0;
  for (const [k, v] of Object.entries(value)) {
    if (added >= 30) break;
    if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = v;
      added += 1;
    } else if (typeof v === 'string') {
      out[k] = truncateString(v, 120);
      added += 1;
    }
  }
  return added > 0 ? out : undefined;
}

export function summarizeResponseForAudit(parsedResponse: unknown): Record<string, unknown> {
  if (parsedResponse === null || parsedResponse === undefined) {
    return {};
  }
  if (Array.isArray(parsedResponse)) {
    return { value_type: 'array', length: parsedResponse.length };
  }
  if (typeof parsedResponse !== 'object') {
    return { value_type: typeof parsedResponse };
  }

  const obj = parsedResponse as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof obj.ok === 'boolean') out.ok = obj.ok;
  if (typeof obj.verdict === 'string' || typeof obj.verdict === 'boolean') {
    out.verdict = obj.verdict;
  }
  if (typeof obj.status === 'string' || typeof obj.status === 'number') {
    out.status = obj.status;
  }
  if (typeof obj.code === 'string' || typeof obj.code === 'number') {
    out.code = obj.code;
  }
  if (typeof obj.error === 'string' && obj.error.length > 0) {
    out.error = truncateString(obj.error, 500);
  }

  const checkpointId =
    typeof obj.checkpoint_id === 'string'
      ? obj.checkpoint_id
      : typeof obj.checkpointId === 'string'
        ? obj.checkpointId
        : isPlainObject(obj.checkpoint) && typeof obj.checkpoint.id === 'string'
          ? obj.checkpoint.id
          : undefined;
  if (checkpointId !== undefined) out.checkpoint_id = checkpointId;

  const blockId =
    typeof obj.block_id === 'string'
      ? obj.block_id
      : typeof obj.blockId === 'string'
        ? obj.blockId
        : undefined;
  if (blockId !== undefined) out.block_id = blockId;

  const taskId =
    typeof obj.task_id === 'string'
      ? obj.task_id
      : typeof obj.taskId === 'string'
        ? obj.taskId
        : undefined;
  if (taskId !== undefined) out.task_id = taskId;

  const stagedId =
    typeof obj.staged_id === 'string'
      ? obj.staged_id
      : typeof obj.stagedId === 'string'
        ? obj.stagedId
        : undefined;
  if (stagedId !== undefined) out.staged_id = stagedId;

  if (typeof obj.applied === 'boolean' || typeof obj.applied === 'number') {
    out.applied = obj.applied;
  }

  const rolledBack =
    typeof obj.rolled_back === 'boolean'
      ? obj.rolled_back
      : typeof obj.rolledBack === 'boolean'
        ? obj.rolledBack
        : undefined;
  if (rolledBack !== undefined) out.rolled_back = rolledBack;

  if (typeof obj.drc_errors === 'number') {
    out.drc_errors = obj.drc_errors;
  } else if (Array.isArray(obj.drc_errors)) {
    out.drc_errors = obj.drc_errors.length;
  } else if (Array.isArray(obj.drcErrors)) {
    out.drc_errors = obj.drcErrors.length;
  }

  if (typeof obj.blocker_count === 'number') {
    out.blocker_count = obj.blocker_count;
  } else if (Array.isArray(obj.blockers)) {
    out.blocker_count = obj.blockers.length;
  }

  const counts = pickShallowScalarCounts(obj.counts);
  if (counts) out.counts = counts;

  if (typeof obj.findings_count === 'number') {
    out.findings_count = obj.findings_count;
  } else if (Array.isArray(obj.findings)) {
    out.findings_count = obj.findings.length;
  }

  if (typeof obj.repair_tickets_count === 'number') {
    out.repair_tickets_count = obj.repair_tickets_count;
  } else if (Array.isArray(obj.repair_tickets)) {
    out.repair_tickets_count = obj.repair_tickets.length;
  } else if (Array.isArray(obj.repairTickets)) {
    out.repair_tickets_count = obj.repairTickets.length;
  }

  if (Array.isArray(obj.created_ids)) {
    out.created_ids_count = obj.created_ids.length;
  } else if (Array.isArray(obj.createdIds)) {
    out.created_ids_count = obj.createdIds.length;
  }

  if (typeof obj.savedPath === 'string') {
    out.savedPath = obj.savedPath;
  } else if (typeof obj.saved_path === 'string') {
    out.savedPath = obj.saved_path;
  }

  if (Array.isArray(obj.pcb_checks)) {
    out.pcb_checks_count = obj.pcb_checks.length;
  }

  if (typeof obj.summary === 'string') {
    out.summary = truncateString(obj.summary, 300);
  } else if (isPlainObject(obj.summary)) {
    const summaryObj = pickShallowScalarCounts(obj.summary);
    if (summaryObj) out.summary = summaryObj;
  }

  const sanitized = sanitizeForAudit(out, { maxArrayItems: 50, maxDepth: 6 });
  return isPlainObject(sanitized) ? sanitized : {};
}

export function verifyOpsLedgerLines(lines: readonly string[]): OpsLedgerVerificationResult {
  let expectedSeq = 1;
  let expectedPrevHash: string = GENESIS_HASH;
  let totalEntries = 0;
  let lastSeq = 0;
  let headHash: string = GENESIS_HASH;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const lineNum = i + 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return {
        valid: false,
        total_entries: totalEntries,
        last_seq: lastSeq,
        head_hash: headHash,
        broken_seq: expectedSeq,
        broken_line: lineNum,
        error: `Invalid JSON at line ${lineNum} (expected seq ${expectedSeq}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }

    if (!isPlainObject(parsed)) {
      return {
        valid: false,
        total_entries: totalEntries,
        last_seq: lastSeq,
        head_hash: headHash,
        broken_seq: expectedSeq,
        broken_line: lineNum,
        error: `Ledger entry at line ${lineNum} is not a JSON object`,
      };
    }

    if (parsed.schema !== OPS_LEDGER_SCHEMA) {
      return {
        valid: false,
        total_entries: totalEntries,
        last_seq: lastSeq,
        head_hash: headHash,
        broken_seq: expectedSeq,
        broken_line: lineNum,
        error: `Unexpected schema at line ${lineNum}: ${String(parsed.schema)}`,
      };
    }

    if (typeof parsed.seq !== 'number' || parsed.seq !== expectedSeq) {
      return {
        valid: false,
        total_entries: totalEntries,
        last_seq: lastSeq,
        head_hash: headHash,
        broken_seq: expectedSeq,
        broken_line: lineNum,
        error: `Sequence discontinuity at line ${lineNum}: expected ${expectedSeq}, got ${String(parsed.seq)}`,
      };
    }

    if (parsed.prev_hash !== expectedPrevHash) {
      return {
        valid: false,
        total_entries: totalEntries,
        last_seq: lastSeq,
        head_hash: headHash,
        broken_seq: expectedSeq,
        broken_line: lineNum,
        error: `prev_hash mismatch at seq ${expectedSeq}`,
      };
    }

    if (typeof parsed.entry_hash !== 'string' || parsed.entry_hash.length === 0) {
      return {
        valid: false,
        total_entries: totalEntries,
        last_seq: lastSeq,
        head_hash: headHash,
        broken_seq: expectedSeq,
        broken_line: lineNum,
        error: `Missing entry_hash at seq ${expectedSeq}`,
      };
    }

    const { entry_hash: recordedHash, ...withoutEntryHash } = parsed;
    const recomputed = computeEntryHash(
      expectedPrevHash,
      withoutEntryHash as unknown as Omit<OpsLedgerEntry, 'entry_hash'>,
    );
    if (recomputed !== recordedHash) {
      return {
        valid: false,
        total_entries: totalEntries,
        last_seq: lastSeq,
        head_hash: headHash,
        broken_seq: expectedSeq,
        broken_line: lineNum,
        error: `entry_hash mismatch at seq ${expectedSeq}`,
      };
    }

    totalEntries += 1;
    lastSeq = expectedSeq;
    headHash = recordedHash;
    expectedPrevHash = recordedHash;
    expectedSeq += 1;
  }

  return {
    valid: true,
    total_entries: totalEntries,
    last_seq: lastSeq,
    head_hash: headHash,
    broken_seq: null,
    broken_line: null,
    error: null,
  };
}

export async function verifyOpsLedgerFile(filePath: string): Promise<OpsLedgerVerificationResult> {
  try {
    const content = await fs.readFile(filePath, 'utf8');
    return verifyOpsLedgerLines(content.split(/\r?\n/));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        valid: true,
        total_entries: 0,
        last_seq: 0,
        head_hash: GENESIS_HASH,
        broken_seq: null,
        broken_line: null,
        error: null,
      };
    }
    return {
      valid: false,
      total_entries: 0,
      last_seq: 0,
      head_hash: GENESIS_HASH,
      broken_seq: 1,
      broken_line: 1,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

interface WorkspaceLedgerState {
  workspaceDir: string;
  filePath: string;
  chain: Promise<void>;
  initialized: boolean;
  seq: number;
  tailHash: string;
  needsLeadingNewline: boolean;
}

function normalizeWorkspaceKey(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function readExistingLedgerTail(filePath: string): Promise<{
  seq: number;
  tailHash: string;
  needsLeadingNewline: boolean;
}> {
  let content: string;
  try {
    const stat = await fs.stat(filePath);
    if (stat.size === 0) {
      return { seq: 0, tailHash: GENESIS_HASH, needsLeadingNewline: false };
    }
    const TAIL_BYTES = 1024 * 1024;
    if (stat.size <= TAIL_BYTES) {
      content = await fs.readFile(filePath, 'utf8');
    } else {
      const fh = await fs.open(filePath, 'r');
      try {
        const readSize = Math.min(stat.size, TAIL_BYTES);
        const buf = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await fh.read(buf, 0, readSize, stat.size - readSize);
        content = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
      // If tail slice contains no newline (huge single line), fall back to full read
      if (!content.includes('\n')) {
        content = await fs.readFile(filePath, 'utf8');
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { seq: 0, tailHash: GENESIS_HASH, needsLeadingNewline: false };
    }
    throw err;
  }

  const needsLeadingNewline = content.length > 0 && !content.endsWith('\n');
  const lines = content.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        isPlainObject(parsed) &&
        typeof parsed.seq === 'number' &&
        Number.isInteger(parsed.seq) &&
        parsed.seq >= 1 &&
        typeof parsed.entry_hash === 'string' &&
        parsed.entry_hash.length > 0
      ) {
        return {
          seq: parsed.seq,
          tailHash: parsed.entry_hash,
          needsLeadingNewline,
        };
      }
    } catch {
      // keep walking backward if tail line is corrupt
    }
  }
  return { seq: 0, tailHash: GENESIS_HASH, needsLeadingNewline };
}

function parseSinceTimestamp(since: string | number | undefined): number | null {
  if (since === undefined || since === null) return null;
  if (typeof since === 'number') {
    return Number.isFinite(since) ? since : null;
  }
  const trimmed = since.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function createWorkspaceOpsLedger(options: WorkspaceOpsLedgerOptions): WorkspaceOpsLedger {
  const defaultWs = path.resolve(options.defaultWorkspaceDir);
  const states = new Map<string, WorkspaceLedgerState>();

  const resolveWs = (workspaceDir?: string | null): string => {
    if (typeof workspaceDir === 'string' && workspaceDir.trim()) {
      return path.resolve(workspaceDir.trim());
    }
    return defaultWs;
  };

  const getState = (workspaceDir?: string | null): WorkspaceLedgerState => {
    const resolved = resolveWs(workspaceDir);
    const key = normalizeWorkspaceKey(resolved);
    let state = states.get(key);
    if (!state) {
      state = {
        workspaceDir: resolved,
        filePath: getOpsLedgerPath(resolved),
        chain: Promise.resolve(),
        initialized: false,
        seq: 0,
        tailHash: GENESIS_HASH,
        needsLeadingNewline: false,
      };
      states.set(key, state);
    }
    return state;
  };

  const append = (
    workspaceDir: string | undefined | null,
    record: OpsLedgerAppendInput,
  ): Promise<OpsLedgerEntry | null> => {
    const state = getState(workspaceDir);

    const task = state.chain.then(async (): Promise<OpsLedgerEntry | null> => {
      try {
        if (!state.initialized) {
          const tail = await readExistingLedgerTail(state.filePath);
          state.seq = tail.seq;
          state.tailHash = tail.tailHash;
          state.needsLeadingNewline = tail.needsLeadingNewline;
          state.initialized = true;
        }

        const nextSeq = state.seq + 1;
        const prevHash = state.tailHash;
        const sanitizedReq = sanitizeForAudit(record.request, { isRequest: true });
        const sanitizedSummary = sanitizeForAudit(record.response_summary ?? {}, {
          maxArrayItems: 50,
          maxDepth: 6,
        });

        const payloadWithoutEntryHash: Omit<OpsLedgerEntry, 'entry_hash'> = {
          schema: OPS_LEDGER_SCHEMA,
          seq: nextSeq,
          ts: record.ts ?? new Date().toISOString(),
          trace_id:
            typeof record.trace_id === 'string' && record.trace_id.trim()
              ? record.trace_id.trim()
              : crypto.randomUUID(),
          session_id:
            typeof record.session_id === 'string' && record.session_id.trim()
              ? record.session_id.trim()
              : null,
          role:
            typeof record.role === 'string' && record.role.trim()
              ? record.role.trim()
              : null,
          module_id:
            typeof record.module_id === 'string' && record.module_id.trim()
              ? record.module_id.trim()
              : null,
          dispatch_epoch:
            typeof record.dispatch_epoch === 'number' && Number.isFinite(record.dispatch_epoch)
              ? record.dispatch_epoch
              : null,
          method: (record.method || 'GET').toUpperCase(),
          endpoint: record.endpoint,
          category: record.category,
          mutating: Boolean(record.mutating),
          status: Number.isFinite(record.status) ? Math.trunc(record.status) : 0,
          ok: Boolean(record.ok),
          duration_ms: Number.isFinite(record.duration_ms)
            ? Math.max(0, Math.round(record.duration_ms))
            : 0,
          request: sanitizedReq === undefined ? null : sanitizedReq,
          response_summary: isPlainObject(sanitizedSummary) ? sanitizedSummary : {},
          response_sha256: record.response_sha256,
          prev_hash: prevHash,
        };

        const entryHash = computeEntryHash(prevHash, payloadWithoutEntryHash);
        const entry: OpsLedgerEntry = {
          ...payloadWithoutEntryHash,
          entry_hash: entryHash,
        };

        await fs.mkdir(path.dirname(state.filePath), { recursive: true });
        const prefix = state.needsLeadingNewline ? '\n' : '';
        await fs.appendFile(state.filePath, `${prefix}${JSON.stringify(entry)}\n`, 'utf8');

        state.seq = nextSeq;
        state.tailHash = entryHash;
        state.needsLeadingNewline = false;
        return entry;
      } catch (err) {
        console.warn(
          `[ops-ledger] Failed to append ledger entry to ${state.filePath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return null;
      }
    });

    // Keep state.chain always fulfilled so one failed write never wedges subsequent appends.
    state.chain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };

  const flushAll = async (): Promise<void> => {
    for (let pass = 0; pass < 4; pass += 1) {
      const pending = Array.from(states.values()).map((s) => s.chain);
      if (pending.length === 0) return;
      await Promise.all(pending);
      const changed = Array.from(states.values()).some((s, idx) => s.chain !== pending[idx]);
      if (!changed) break;
    }
  };

  const readLedger = async (
    workspaceDir?: string | null,
    opts?: ReadOpsLedgerOptions,
  ): Promise<ReadOpsLedgerResult> => {
    const resolved = resolveWs(workspaceDir);
    const key = normalizeWorkspaceKey(resolved);
    const state = states.get(key);
    if (state) {
      await state.chain;
    }

    const filePath = getOpsLedgerPath(resolved);
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return {
          ledger_path: filePath,
          exists: false,
          verification: opts?.verify
            ? {
                valid: true,
                total_entries: 0,
                last_seq: 0,
                head_hash: GENESIS_HASH,
                broken_seq: null,
                broken_line: null,
                error: null,
              }
            : null,
          total: 0,
          entries: [],
        };
      }
      throw err;
    }

    const rawLines = content.split(/\r?\n/);
    const verification = opts?.verify ? verifyOpsLedgerLines(rawLines) : null;

    const parsedEntries: OpsLedgerEntry[] = [];
    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (isPlainObject(obj)) {
          parsedEntries.push(obj as unknown as OpsLedgerEntry);
        }
      } catch {
        // Invalid lines are reported via verification
      }
    }

    const sessionFilter =
      typeof opts?.sessionId === 'string' && opts.sessionId.trim() ? opts.sessionId.trim() : null;
    const mutatingOnly = opts?.mutatingOnly === true;
    const sinceMs = parseSinceTimestamp(opts?.since);

    const filtered = parsedEntries.filter((entry) => {
      if (sessionFilter !== null && entry.session_id !== sessionFilter) return false;
      if (mutatingOnly && entry.mutating !== true) return false;
      if (sinceMs !== null) {
        const entryMs = Date.parse(entry.ts);
        if (!Number.isFinite(entryMs) || entryMs < sinceMs) return false;
      }
      return true;
    });

    const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 500;
    const limit = Math.max(1, Math.min(5000, rawLimit));
    const entries = filtered.length > limit ? filtered.slice(-limit) : filtered;

    return {
      ledger_path: filePath,
      exists: true,
      verification,
      total: filtered.length,
      entries,
    };
  };

  return {
    getLedgerPath: (workspaceDir?: string) => getOpsLedgerPath(resolveWs(workspaceDir)),
    append,
    flushAll,
    readLedger,
  };
}
