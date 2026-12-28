import crypto from "node:crypto";
import {
  OPS_LEDGER_GENESIS,
  OPS_LEDGER_SCHEMA,
  type OpsLedgerEntry,
  type OpsLedgerVerification,
} from "./types";

// ============================================================================
// 2. Pure Crypto, Canonical JSON, Ledger Verification & Secret Redaction
// ============================================================================

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * Deterministic canonical JSON (identical to `opsLedger.ts` and `scripts/audit-bundle.mjs`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

export function computeOpsLedgerEntryHash(
  prevHash: string,
  payloadWithoutEntryHash: Omit<OpsLedgerEntry, "entry_hash">,
): string {
  return sha256Hex(`${prevHash}\n${canonicalJson(payloadWithoutEntryHash)}`);
}

/**
 * Verifies raw `ops-ledger.jsonl` text for monotonic `seq`, `prev_hash` linkage,
 * and SHA-256 `entry_hash` integrity.
 */
export function verifyOpsLedgerText(rawText: string): {
  verification: OpsLedgerVerification;
  entries: OpsLedgerEntry[];
} {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return {
      verification: {
        present: true,
        valid: true,
        entry_count: 0,
        head_hash: null,
        tail_hash: null,
      },
      entries: [],
    };
  }

  const entries: OpsLedgerEntry[] = [];
  let expectedPrev = OPS_LEDGER_GENESIS as string;
  let expectedSeq = 1;
  let headHash: string | null = null;
  let tailHash: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    let parsed: OpsLedgerEntry;
    try {
      parsed = JSON.parse(lines[i]!) as OpsLedgerEntry;
    } catch (err) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: expectedSeq,
          error: `Line ${i + 1}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
        },
        entries,
      };
    }

    if (parsed.schema !== OPS_LEDGER_SCHEMA) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: expectedSeq,
          error: `Line ${i + 1}: unexpected schema ${String(parsed.schema)}`,
        },
        entries,
      };
    }
    if (parsed.seq !== expectedSeq) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: expectedSeq,
          error: `Line ${i + 1}: expected seq ${expectedSeq}, got ${String(parsed.seq)}`,
        },
        entries,
      };
    }
    if (parsed.prev_hash !== expectedPrev) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: parsed.seq,
          error: `seq ${parsed.seq}: prev_hash mismatch`,
        },
        entries,
      };
    }

    const { entry_hash, ...rest } = parsed;
    const expectedHash = computeOpsLedgerEntryHash(parsed.prev_hash, rest);
    if (entry_hash !== expectedHash) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: parsed.seq,
          error: `seq ${parsed.seq}: entry_hash mismatch (tampered payload)`,
        },
        entries,
      };
    }

    if (headHash === null) headHash = entry_hash;
    tailHash = entry_hash;
    expectedPrev = entry_hash;
    expectedSeq += 1;
    entries.push(parsed);
  }

  return {
    verification: {
      present: true,
      valid: true,
      entry_count: entries.length,
      head_hash: headHash,
      tail_hash: tailHash,
    },
    entries,
  };
}

const SENSITIVE_KEY_RE =
  /(?:secret|token|api[_-]?key|authorization|password|passwd|cookie|credential|private[_-]?key)/i;
const BEARER_VALUE_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;

export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[MAX_DEPTH]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.replace(BEARER_VALUE_RE, "$1[REDACTED]");
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = sanitizeAuditValue(v, depth + 1);
    }
  }
  return out;
}
