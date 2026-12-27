/**
 * 库 3：子电路模组 RAG 库（subcircuit_modules，存放在私有 parts-memory.db 中）。
 *
 * 三层渐进结构：
 * - L1：语义与结构化索引（domain / input_rails / output_rails / interfaces / summary / key_tradeoffs / trust_level）
 * - L2：位号模板化电气蓝图（U$1 / R$1 / C$1；被动件同时带规格元组；topology_hash 忽略阻容厂牌 lcsc_id）
 * - L3：相对布局骨架（(dx, dy, rotation, mirror)，不存死导线，复原后由 A* 自动连线）
 *
 * 实例化联动库 1 / 库 2：
 * - 强制并发实时验库存、价格与 UUID；
 * - 被动件缺货时自动查 lcsc-catalog.db 推荐同规格基础库有货替身；
 * - 核心 IC 缺货时绝不自动乱替，直接调用选型雷达给出 5–8 条候选供 Agent 决策。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from './sqliteCompat.js';
import { buildCjkBigrams, normalizeLcscId } from './partsMemoryStore.js';
import { getLcscCatalogStore, type RadarNeighborItem } from './lcscCatalogStore.js';
import { resolveMemoryDir, resolvePiHomeDir } from './toolsConfig.js';

export type ModuleDomain = 'power' | 'interface' | 'mcu_min' | 'analog' | 'driver' | 'sensor' | 'other';
export type ModuleTrustLevel = 'candidate' | 'community_verified' | 'verified' | 'board_proven';
export type ModuleSourceType = 'local' | 'oshwhub' | 'github_open_eda' | 'vendor_evb';

export function normalizeModuleSourceType(raw: unknown): ModuleSourceType {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'local' || s === 'oshwhub' || s === 'github_open_eda' || s === 'vendor_evb') {
    return s;
  }
  if (s.startsWith('github_')) {
    return 'github_open_eda';
  }
  return 'local';
}

export interface ModulePortSpec {
  name: string;
  dir: 'in' | 'out' | 'bidir' | 'power';
  spec?: string;
}

export interface PassiveSpecTuple {
  kind: 'capacitor' | 'resistor' | 'inductor';
  value: string;
  package?: string;
  voltage_min?: string;
  dielectric?: string;
  tolerance?: string;
}

export interface ModuleBlueprintComponent {
  /** 模板位号，如 U$1 / R$1 / C$1 */
  ref: string;
  part?: string;
  value?: string;
  lcsc?: string;
  eda_device_uuid?: string;
  pkg?: string;
  is_core?: boolean;
  /** 被动件规格元组：缺货实例化时用于查域 1 自动换基础库同规格替身 */
  passive_spec?: PassiveSpecTuple;
  pins?: Record<string, string>;
  note?: string;
}

export interface ModuleBlueprint {
  ports: ModulePortSpec[];
  components: ModuleBlueprintComponent[];
  /** 网名 -> ["U$1.1", "C$1.1"] */
  nets: Record<string, string[]>;
  design_notes?: string[];
}

export interface ModuleLayoutHint {
  ref: string;
  dx: number;
  dy: number;
  rotation?: number;
  mirror?: boolean;
}

export interface SubcircuitModuleRecord {
  module_id: string;
  title: string;
  domain: ModuleDomain;
  summary: string;
  key_tradeoffs: string;
  input_rails: string[];
  output_rails: string[];
  interfaces: string[];
  core_lcsc_ids: string[];
  topology_hash: string;
  blueprint: ModuleBlueprint;
  layout_hints: ModuleLayoutHint[];
  trust_level: ModuleTrustLevel;
  source_type: ModuleSourceType;
  source_url: string;
  source_author: string;
  source_license: string;
  use_count: number;
  content_hash: string;
  created_at: number;
  updated_at: number;
}

export interface SubcircuitUpsertInput {
  module_id?: string;
  title: string;
  domain: ModuleDomain;
  summary: string;
  key_tradeoffs?: string;
  input_rails?: string[];
  output_rails?: string[];
  interfaces?: string[];
  blueprint: ModuleBlueprint;
  layout_hints?: ModuleLayoutHint[];
  trust_level?: ModuleTrustLevel;
  source_type?: ModuleSourceType;
  source_url?: string;
  source_author?: string;
  source_license?: string;
}

export interface InstantiatedComponent extends ModuleBlueprintComponent {
  template_ref: string;
  live_stock?: number | null;
  live_library_type?: string;
  out_of_stock?: boolean;
  /** 被动件缺货时从库 1 推荐的基础库/现货同规格替身 */
  suggested_passive_substitutes?: Array<{
    lcsc_id: string;
    mpn: string;
    package: string;
    library_type: string;
    stock: number;
  }>;
  /** 核心 IC 缺货时从库 1/2 弹出的选型雷达（非自动替代，交由 Agent 决策） */
  suggested_ic_radar?: RadarNeighborItem[];
}

export interface InstantiateModuleResult {
  ok: boolean;
  module_id: string;
  title: string;
  ref_block_start: number;
  ref_map: Record<string, string>;
  ports: ModulePortSpec[];
  components: InstantiatedComponent[];
  nets: Record<string, string[]>;
  design_notes: string[];
  layout_hints: ModuleLayoutHint[];
  warnings: string[];
}

export interface VerificationReceiptChecks {
  yamlParsed: boolean;
  circuitValidated: boolean;
  electricalVerified: boolean;
  livePartsVerified: boolean;
  portsClosed: boolean;
  boardEvidence?: string;
  /** Mandatory BOM/content hash binding for `board_proven` (must strictly equal `module.content_hash`). */
  boardEvidenceContentHash?: string;
}

export interface VerificationReceipt {
  moduleId: string;
  sourceContentHash: string;
  verifierVersion: string;
  checks: VerificationReceiptChecks;
  verdict: 'pass' | 'fail';
  attempts: number;
  createdAt: number;
  /** Target high-trust level (`verified` default; `board_proven` requires non-empty BOM-matched `checks.boardEvidence` + `boardEvidenceContentHash`). */
  targetTrust?: 'verified' | 'board_proven';
  /** Mandatory explicit BOM/content hash binding for `board_proven`实板证据 (may also be supplied on `checks.boardEvidenceContentHash`; must equal `sourceContentHash`). */
  boardEvidenceContentHash?: string;
  /** Optional structured evidence provenance tags for auditability. */
  evidenceRefs?: {
    projectDir?: string;
    taskId?: string;
    electricalReportVerdict?: string;
    verifiedLcscIds?: string[];
    ragSnapshotVersion?: string;
  };
}

export interface CommitVerifiedModuleResult {
  ok: boolean;
  promoted: boolean;
  idempotent?: boolean;
  trust_level?: ModuleTrustLevel;
  reason?: string;
}

export const MAX_VERIFICATION_ATTEMPTS = 4;

const TRUST_RANK: Record<ModuleTrustLevel, number> = {
  candidate: 1,
  community_verified: 2,
  verified: 3,
  board_proven: 4,
};

const SUBCIRCUIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS subcircuit_modules (
  module_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  domain TEXT NOT NULL,
  summary TEXT NOT NULL,
  key_tradeoffs TEXT NOT NULL DEFAULT '',
  input_rails TEXT NOT NULL DEFAULT '[]',
  output_rails TEXT NOT NULL DEFAULT '[]',
  interfaces TEXT NOT NULL DEFAULT '[]',
  core_lcsc_ids TEXT NOT NULL DEFAULT '[]',
  topology_hash TEXT NOT NULL,
  blueprint_json TEXT NOT NULL,
  layout_hints_json TEXT NOT NULL DEFAULT '[]',
  trust_level TEXT NOT NULL DEFAULT 'candidate',
  source_type TEXT NOT NULL DEFAULT 'local',
  source_url TEXT NOT NULL DEFAULT '',
  source_author TEXT NOT NULL DEFAULT '',
  source_license TEXT NOT NULL DEFAULT '',
  use_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subcircuit_domain_trust ON subcircuit_modules(domain, trust_level);
CREATE INDEX IF NOT EXISTS idx_subcircuit_topo_hash ON subcircuit_modules(topology_hash);

CREATE VIRTUAL TABLE IF NOT EXISTS subcircuit_modules_fts USING fts5(
  module_id UNINDEXED,
  domain UNINDEXED,
  search_text,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS module_verification_receipts (
  module_id TEXT NOT NULL,
  source_content_hash TEXT NOT NULL,
  verifier_version TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (module_id, source_content_hash),
  FOREIGN KEY (module_id) REFERENCES subcircuit_modules(module_id) ON DELETE CASCADE
);
`;

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isPassiveRef(ref: string): boolean {
  return /^(R|C|L|FB)\$?\d+/i.test(ref.trim());
}

/** 将具体位号（U101 / R101 / R102 / C101）归一化为模板位号（U$1 / R$1 / R$2 / C$1）。 */
export function normalizeBlueprintRefs(
  blueprint: ModuleBlueprint,
  layoutHints: ModuleLayoutHint[] = [],
): { blueprint: ModuleBlueprint; layoutHints: ModuleLayoutHint[]; refMap: Record<string, string> } {
  const counters = new Map<string, number>();
  const refMap: Record<string, string> = {};

  const normComp = (rawRef: string): string => {
    const trimmed = rawRef.trim();
    if (refMap[trimmed]) return refMap[trimmed];
    if (/^[A-Za-z]+\$\d+$/.test(trimmed)) {
      refMap[trimmed] = trimmed;
      return trimmed;
    }
    const m = /^([A-Za-z]+)/.exec(trimmed);
    const prefix = (m ? m[1] : 'X').toUpperCase();
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    const tpl = `${prefix}$${next}`;
    refMap[trimmed] = tpl;
    return tpl;
  };

  const components: ModuleBlueprintComponent[] = blueprint.components.map((c) => ({
    ...c,
    ref: normComp(c.ref),
    ...(c.lcsc ? { lcsc: normalizeLcscId(c.lcsc) } : {}),
  }));

  const nets: Record<string, string[]> = {};
  for (const [netName, pins] of Object.entries(blueprint.nets ?? {})) {
    nets[netName] = (pins ?? []).map((p) => {
      const dot = p.indexOf('.');
      if (dot < 0) return p;
      const oldRef = p.slice(0, dot).trim();
      const pin = p.slice(dot + 1).trim();
      return `${refMap[oldRef] ?? oldRef}.${pin}`;
    });
  }

  const mappedHints: ModuleLayoutHint[] = layoutHints.map((h) => ({
    ...h,
    ref: refMap[h.ref.trim()] ?? h.ref.trim(),
  }));

  return {
    blueprint: {
      ports: blueprint.ports ?? [],
      components,
      nets,
      design_notes: blueprint.design_notes ?? [],
    },
    layoutHints: mappedHints,
    refMap,
  };
}

/**
 * 计算拓扑去重哈希：
 * 锁定「核心 IC 型号/料号 + 端口名 + 关键连接拓扑 + output_rails」，
 * 故意忽略阻容感厂商 lcsc_id（只认标称值与拓扑），避免同模块换电容厂家重复入库，也不把 5V/3.3V 版互相覆盖。
 */
export function computeTopologyHash(
  blueprint: ModuleBlueprint,
  outputRails: string[] = [],
): string {
  const coreSig = blueprint.components
    .filter((c) => c.is_core || !isPassiveRef(c.ref))
    .map((c) => `${c.ref}:${(c.part || c.lcsc || '').toUpperCase().trim()}`)
    .sort();
  const passiveSig = blueprint.components
    .filter((c) => !c.is_core && isPassiveRef(c.ref))
    .map((c) => `${c.ref}:${(c.passive_spec?.value || c.value || '').toUpperCase().trim()}`)
    .sort();
  const portSig = (blueprint.ports ?? []).map((p) => `${p.name.toUpperCase()}:${p.dir}`).sort();
  const netSig = Object.entries(blueprint.nets ?? {})
    .map(([net, pins]) => `${net.toUpperCase()}=[${[...pins].sort().join(',')}]`)
    .sort();
  const railsSig = [...outputRails].map((r) => r.toUpperCase().trim()).sort();

  const payload = JSON.stringify({ coreSig, passiveSig, portSig, netSig, railsSig });
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 16);
}

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((v) => canonicalJson(v)).join(',')}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

function normalizeStringList(items?: readonly string[]): string[] {
  if (!Array.isArray(items)) return [];
  return items.map((s) => String(s).trim()).filter(Boolean);
}

export function computeCanonicalModuleContentPayload(fields: {
  title: string;
  domain: string;
  summary: string;
  key_tradeoffs?: string;
  input_rails?: readonly string[];
  output_rails?: readonly string[];
  interfaces?: readonly string[];
  blueprint: ModuleBlueprint;
}): string {
  return canonicalJson({
    schema: 'subcircuit-content/v2',
    title: String(fields.title ?? '').trim(),
    domain: String(fields.domain ?? '').trim(),
    summary: String(fields.summary ?? '').trim(),
    key_tradeoffs: String(fields.key_tradeoffs ?? '').trim(),
    input_rails: normalizeStringList(fields.input_rails),
    output_rails: normalizeStringList(fields.output_rails),
    interfaces: normalizeStringList(fields.interfaces),
    blueprint: fields.blueprint,
  });
}

/**
 * Unified canonical content hash (full 64-hex SHA-256) shared across `upsertModule` and `patchModule`.
 * Covers title, domain, summary, key_tradeoffs, input_rails, output_rails, interfaces, and blueprint.
 */
export function computeCanonicalModuleContentHash(fields: {
  title: string;
  domain: string;
  summary: string;
  key_tradeoffs?: string;
  input_rails?: readonly string[];
  output_rails?: readonly string[];
  interfaces?: readonly string[];
  blueprint: ModuleBlueprint;
}): string {
  return crypto.createHash('sha256').update(computeCanonicalModuleContentPayload(fields)).digest('hex');
}

function buildModuleFtsText(m: {
  title: string;
  domain: string;
  summary: string;
  key_tradeoffs: string;
  input_rails: string[];
  output_rails: string[];
  interfaces: string[];
  core_lcsc_ids: string[];
  blueprint: ModuleBlueprint;
}): string {
  const parts = [
    m.title,
    m.domain,
    m.summary,
    m.key_tradeoffs,
    m.input_rails.join(' '),
    m.output_rails.join(' '),
    m.interfaces.join(' '),
    m.core_lcsc_ids.join(' '),
    m.blueprint.components.map((c) => `${c.part ?? ''} ${c.value ?? ''} ${c.lcsc ?? ''}`).join(' '),
  ]
    .filter(Boolean)
    .join(' ');
  const norm = parts.replace(/[-_./\\,;:()[\]{}<>"'`*?^=+|#@!$&~%]+/g, ' ');
  return [parts, norm, buildCjkBigrams(parts)].filter(Boolean).join(' \n ');
}

function toFtsQuery(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[-_./\\,;:()[\]{}<>"'`*?^=+|#@!$&~%]+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const tokens = cleaned.split(/\s+/).filter(Boolean).slice(0, 10);
  const terms: string[] = [];
  for (const t of tokens) {
    if (/[\u4e00-\u9fff]/.test(t)) {
      const bi = buildCjkBigrams(t).split(/\s+/).filter(Boolean).slice(0, 4);
      if (bi.length) terms.push(`(${bi.map((x) => `"${x}"`).join(' OR ')})`);
    } else {
      terms.push(`"${t}"*`);
    }
  }
  return terms.join(' OR ');
}

function resolveDefaultSubcircuitSeedPaths(): string[] {
  const paths: string[] = [];
  paths.push(path.join(resolvePiHomeDir(), 'subcircuits', 'seed-modules.json'));
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    paths.push(path.resolve(here, '..', '..', '..', 'agent-assets', 'subcircuits', 'seed-modules.json'));
  } catch {
    // ignore
  }
  return Array.from(new Set(paths));
}

export class SubcircuitStore {
  readonly dbPath: string;
  private db: DatabaseSync;
  private closed = false;
  private inBatchTx = false;

  constructor(options: { dbPath?: string; memoryDir?: string; seedDefaults?: boolean; seedFilePath?: string } = {}) {
    const isMemory = options.dbPath === ':memory:';
    const dir =
      options.memoryDir ??
      (!isMemory && options.dbPath
        ? path.dirname(path.resolve(options.dbPath))
        : resolveMemoryDir());
    this.dbPath = isMemory
      ? ':memory:'
      : options.dbPath
        ? path.resolve(options.dbPath)
        : path.join(dir, 'parts-memory.db');
    if (!isMemory) {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    this.db.exec('PRAGMA busy_timeout = 10000');
    if (!isMemory) {
      this.db.exec('PRAGMA journal_mode = WAL');
      this.db.exec('PRAGMA synchronous = NORMAL');
      this.db.exec('PRAGMA journal_size_limit = 16777216');
      this.db.exec('PRAGMA wal_autocheckpoint = 1000');
    }
    this.db.exec(SUBCIRCUIT_SCHEMA);
    // Neutralize any legacy source_type values starting with github_ without hardcoding legacy strings.
    this.db
      .prepare("UPDATE subcircuit_modules SET source_type = 'github_open_eda' WHERE source_type LIKE 'github_%' AND source_type <> 'github_open_eda'")
      .run();
    // V2-P2-01: Normalize any legacy short (<64-hex) content_hash rows on startup and re-verify receipts.
    this.normalizeLegacyContentHashes();
    if (options.seedDefaults === true) {
      this.seedDefaultModules(options.seedFilePath);
    }
  }

  /**
   * V2-P2-01: Startup migration normalizing legacy non-64-hex `content_hash` rows (e.g. old 40/16-char hashes)
   * to full 64-hex canonical SHA-256. Any receipt whose `source_content_hash` no longer matches is invalidated
   * and affected `verified`/`board_proven` modules are demoted to `candidate`.
   */
  normalizeLegacyContentHashes(): { normalized: number; demoted: number } {
    const legacyRows = this.db
      .prepare(
        "SELECT * FROM subcircuit_modules WHERE length(content_hash) <> 64 OR content_hash GLOB '*[^0-9a-fA-F]*'",
      )
      .all() as Array<Record<string, unknown>>;
    if (legacyRows.length === 0) return { normalized: 0, demoted: 0 };

    let normalized = 0;
    let demoted = 0;
    const manageTx = !this.inBatchTx;
    if (manageTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const rawRow of legacyRows) {
        const rec = this.rowToRecord(rawRow);
        const canonicalHash = computeCanonicalModuleContentHash({
          title: rec.title,
          domain: rec.domain,
          summary: rec.summary,
          key_tradeoffs: rec.key_tradeoffs,
          input_rails: rec.input_rails,
          output_rails: rec.output_rails,
          interfaces: rec.interfaces,
          blueprint: rec.blueprint,
        });
        let nextTrust: ModuleTrustLevel = rec.trust_level;
        if (nextTrust === 'board_proven') {
          if (!this.hasValidReceiptForHash(rec.module_id, canonicalHash, 'board_proven')) {
            nextTrust = this.hasValidReceiptForHash(rec.module_id, canonicalHash, 'verified')
              ? 'verified'
              : 'candidate';
          }
        } else if (nextTrust === 'verified') {
          if (!this.hasValidReceiptForHash(rec.module_id, canonicalHash, 'verified')) {
            nextTrust = 'candidate';
          }
        }
        if (nextTrust !== rec.trust_level) {
          demoted += 1;
        }
        this.db
          .prepare('DELETE FROM module_verification_receipts WHERE module_id = ? AND source_content_hash <> ?')
          .run(rec.module_id, canonicalHash);
        if (TRUST_RANK[nextTrust] < TRUST_RANK['verified']) {
          this.db.prepare('DELETE FROM module_verification_receipts WHERE module_id = ?').run(rec.module_id);
        }
        this.db
          .prepare('UPDATE subcircuit_modules SET content_hash = ?, trust_level = ? WHERE module_id = ?')
          .run(canonicalHash, nextTrust, rec.module_id);
        normalized += 1;
      }
      this.db.exec('COMMIT');
      return { normalized, demoted };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  /** 幂等补齐官方/经典冷启动子电路种子模块（按 module_id / topology_hash 去重，绝不覆盖用户修改）。 */
  seedDefaultModules(explicitSeedFilePath?: string): { seeded: number; skipped: number } {
    const candidates = explicitSeedFilePath ? [explicitSeedFilePath] : resolveDefaultSubcircuitSeedPaths();
    const seedPath = candidates.find((p) => p && fs.existsSync(p));
    if (!seedPath) return { seeded: 0, skipped: 0 };
    let items: SubcircuitUpsertInput[] = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(seedPath, 'utf8')) as unknown;
      if (Array.isArray(parsed)) items = parsed as SubcircuitUpsertInput[];
    } catch {
      return { seeded: 0, skipped: 0 };
    }
    let seeded = 0;
    let skipped = 0;
    const manageTx = !this.inBatchTx;
    if (manageTx) {
      this.inBatchTx = true;
      this.db.exec('BEGIN IMMEDIATE');
    }
    try {
      for (const item of items) {
        if (!item || !item.title || !item.blueprint) continue;
        if (item.module_id && this.getModule(item.module_id)) {
          skipped += 1;
          continue;
        }
        const norm = normalizeBlueprintRefs(item.blueprint);
        const topoHash = computeTopologyHash(norm.blueprint, item.output_rails ?? []);
        const existingTopo = this.db
          .prepare('SELECT module_id FROM subcircuit_modules WHERE topology_hash = ? LIMIT 1')
          .get(topoHash) as { module_id?: string } | undefined;
        if (existingTopo?.module_id) {
          skipped += 1;
          continue;
        }
        this.upsertModule(item);
        seeded += 1;
      }
      if (manageTx) this.db.exec('COMMIT');
    } catch (err) {
      if (manageTx) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      throw err;
    } finally {
      if (manageTx) this.inBatchTx = false;
    }
    return { seeded, skipped };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  isClosed(): boolean {
    return this.closed;
  }

  private hasValidReceiptForHash(
    moduleId: string,
    contentHash: string,
    requiredTrust: 'verified' | 'board_proven',
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT receipt_json FROM module_verification_receipts
         WHERE module_id = ? AND source_content_hash = ? LIMIT 1`,
      )
      .get(moduleId, contentHash) as { receipt_json?: string } | undefined;
    if (!row?.receipt_json) return false;
    const receipt = safeJson<VerificationReceipt | null>(row.receipt_json, null);
    if (!receipt || receipt.verdict !== 'pass') return false;
    const c = receipt.checks;
    if (
      !c ||
      c.yamlParsed !== true ||
      c.circuitValidated !== true ||
      c.electricalVerified !== true ||
      c.livePartsVerified !== true ||
      c.portsClosed !== true
    ) {
      return false;
    }
    if (requiredTrust === 'board_proven') {
      if (typeof c.boardEvidence !== 'string' || !c.boardEvidence.trim()) return false;
      const hashFromChecks =
        typeof c.boardEvidenceContentHash === 'string' ? c.boardEvidenceContentHash.trim() : '';
      const hashFromReceipt =
        typeof receipt.boardEvidenceContentHash === 'string' ? receipt.boardEvidenceContentHash.trim() : '';
      if (hashFromChecks && hashFromReceipt && hashFromChecks !== hashFromReceipt) return false;
      const effectiveBoardHash = hashFromChecks || hashFromReceipt;
      if (!effectiveBoardHash || effectiveBoardHash !== contentHash) return false;
    }
    return true;
  }

  private rowToRecord(r: Record<string, unknown>): SubcircuitModuleRecord {
    return {
      module_id: String(r.module_id),
      title: String(r.title),
      domain: String(r.domain) as ModuleDomain,
      summary: String(r.summary),
      key_tradeoffs: String(r.key_tradeoffs ?? ''),
      input_rails: safeJson<string[]>(r.input_rails, []),
      output_rails: safeJson<string[]>(r.output_rails, []),
      interfaces: safeJson<string[]>(r.interfaces, []),
      core_lcsc_ids: safeJson<string[]>(r.core_lcsc_ids, []),
      topology_hash: String(r.topology_hash),
      blueprint: safeJson<ModuleBlueprint>(r.blueprint_json, { ports: [], components: [], nets: {} }),
      layout_hints: safeJson<ModuleLayoutHint[]>(r.layout_hints_json, []),
      trust_level: String(r.trust_level) as ModuleTrustLevel,
      source_type: normalizeModuleSourceType(r.source_type),
      source_url: String(r.source_url ?? ''),
      source_author: String(r.source_author ?? ''),
      source_license: String(r.source_license ?? ''),
      use_count: Number(r.use_count ?? 0),
      content_hash: String(r.content_hash ?? ''),
      created_at: Number(r.created_at ?? 0),
      updated_at: Number(r.updated_at ?? 0),
    };
  }

  upsertModule(input: SubcircuitUpsertInput): { module: SubcircuitModuleRecord; created: boolean; dedupedByTopology: boolean } {
    const { blueprint, layoutHints } = normalizeBlueprintRefs(input.blueprint, input.layout_hints ?? []);
    const outputRails = normalizeStringList(input.output_rails);
    const inputRails = normalizeStringList(input.input_rails);
    const interfaces = normalizeStringList(input.interfaces);
    const title = input.title.trim();
    const summary = input.summary.trim();
    const keyTradeoffs = (input.key_tradeoffs ?? '').trim();
    const sourceType = normalizeModuleSourceType(input.source_type ?? 'local');
    const topologyHash = computeTopologyHash(blueprint, outputRails);
    const coreLcscIds = Array.from(
      new Set(
        blueprint.components
          .filter((c) => (c.is_core || !isPassiveRef(c.ref)) && c.lcsc)
          .map((c) => normalizeLcscId(c.lcsc!)),
      ),
    );

    const ftsText = buildModuleFtsText({
      title,
      domain: input.domain,
      summary,
      key_tradeoffs: keyTradeoffs,
      input_rails: inputRails,
      output_rails: outputRails,
      interfaces,
      core_lcsc_ids: coreLcscIds,
      blueprint,
    });
    const newCanonicalPayload = computeCanonicalModuleContentPayload({
      title,
      domain: input.domain,
      summary,
      key_tradeoffs: keyTradeoffs,
      input_rails: inputRails,
      output_rails: outputRails,
      interfaces,
      blueprint,
    });
    const computedHash = crypto.createHash('sha256').update(newCanonicalPayload).digest('hex');

    let moduleId = '';
    let created = false;
    let dedupedByTopology = false;

    const manageTx = !this.inBatchTx;
    if (manageTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingByTopo = this.db
        .prepare('SELECT * FROM subcircuit_modules WHERE topology_hash = ? LIMIT 1')
        .get(topologyHash) as Record<string, unknown> | undefined;
      const existingById = input.module_id
        ? (this.db.prepare('SELECT * FROM subcircuit_modules WHERE module_id = ?').get(input.module_id) as
            | Record<string, unknown>
            | undefined)
        : undefined;

      const existingRow = existingById ?? existingByTopo;
      const existing = existingRow ? this.rowToRecord(existingRow) : null;
      created = !existing;
      dedupedByTopology = Boolean(!existingById && existingByTopo);
      moduleId = existing
        ? existing.module_id
        : input.module_id || `mod_${input.domain}_${topologyHash.slice(0, 8)}`;

      const now = Date.now();
      let contentChanged = false;
      let contentHash = computedHash;
      let finalTrust: ModuleTrustLevel;

      if (!existing) {
        // Generic upsert NEVER creates unreceipted verified / board_proven modules.
        finalTrust = input.trust_level === 'community_verified' ? 'community_verified' : 'candidate';
      } else {
        const prevCanonicalPayload = computeCanonicalModuleContentPayload({
          title: existing.title,
          domain: existing.domain,
          summary: existing.summary,
          key_tradeoffs: existing.key_tradeoffs,
          input_rails: existing.input_rails,
          output_rails: existing.output_rails,
          interfaces: existing.interfaces,
          blueprint: existing.blueprint,
        });
        contentChanged = prevCanonicalPayload !== newCanonicalPayload;

        if (contentChanged) {
          // Any BOM/content/rails/interfaces change unconditionally demotes to candidate and invalidates old receipts.
          finalTrust = 'candidate';
          contentHash = computedHash;
        } else {
          // Identical content: upgrade any non-64-hex legacy hash to canonical 64-hex SHA-256 and re-verify trust.
          const isCanonicalHex64 = /^[0-9a-f]{64}$/i.test(existing.content_hash);
          contentHash = isCanonicalHex64 ? existing.content_hash.toLowerCase() : computedHash;
          let validPrevTrust: ModuleTrustLevel = existing.trust_level;
          if (validPrevTrust === 'board_proven' && !this.hasValidReceiptForHash(moduleId, contentHash, 'board_proven')) {
            validPrevTrust = this.hasValidReceiptForHash(moduleId, contentHash, 'verified') ? 'verified' : 'candidate';
          } else if (validPrevTrust === 'verified' && !this.hasValidReceiptForHash(moduleId, contentHash, 'verified')) {
            validPrevTrust = 'candidate';
          }

          if (!input.trust_level) {
            finalTrust = validPrevTrust;
          } else if (input.trust_level === 'verified' || input.trust_level === 'board_proven') {
            // Generic upsert NEVER grants or escalates unreceipted high trust.
            finalTrust = validPrevTrust;
          } else if (TRUST_RANK[input.trust_level] < TRUST_RANK[validPrevTrust]) {
            // Explicit downgrade allowed.
            finalTrust = input.trust_level;
          } else if (input.trust_level === 'community_verified' && validPrevTrust === 'candidate') {
            finalTrust = 'community_verified';
          } else {
            finalTrust = validPrevTrust;
          }
        }
      }

      this.db
        .prepare(
          `INSERT INTO subcircuit_modules (
            module_id, title, domain, summary, key_tradeoffs,
            input_rails, output_rails, interfaces, core_lcsc_ids,
            topology_hash, blueprint_json, layout_hints_json,
            trust_level, source_type, source_url, source_author, source_license,
            use_count, content_hash, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(module_id) DO UPDATE SET
            title = excluded.title,
            domain = excluded.domain,
            summary = excluded.summary,
            key_tradeoffs = excluded.key_tradeoffs,
            input_rails = excluded.input_rails,
            output_rails = excluded.output_rails,
            interfaces = excluded.interfaces,
            core_lcsc_ids = excluded.core_lcsc_ids,
            topology_hash = excluded.topology_hash,
            blueprint_json = excluded.blueprint_json,
            layout_hints_json = CASE WHEN excluded.layout_hints_json <> '[]' THEN excluded.layout_hints_json ELSE subcircuit_modules.layout_hints_json END,
            trust_level = excluded.trust_level,
            source_type = excluded.source_type,
            source_url = CASE WHEN excluded.source_url <> '' THEN excluded.source_url ELSE subcircuit_modules.source_url END,
            source_author = CASE WHEN excluded.source_author <> '' THEN excluded.source_author ELSE subcircuit_modules.source_author END,
            source_license = CASE WHEN excluded.source_license <> '' THEN excluded.source_license ELSE subcircuit_modules.source_license END,
            content_hash = excluded.content_hash,
            updated_at = excluded.updated_at`,
        )
        .run(
          moduleId,
          title,
          input.domain,
          summary,
          keyTradeoffs,
          JSON.stringify(inputRails),
          JSON.stringify(outputRails),
          JSON.stringify(interfaces),
          JSON.stringify(coreLcscIds),
          topologyHash,
          JSON.stringify(blueprint),
          JSON.stringify(layoutHints),
          finalTrust,
          sourceType,
          input.source_url ?? '',
          input.source_author ?? '',
          input.source_license ?? '',
          existing ? existing.use_count : 0,
          contentHash,
          existing ? existing.created_at : now,
          now,
        );

      this.db.prepare('DELETE FROM subcircuit_modules_fts WHERE module_id = ?').run(moduleId);
      this.db
        .prepare('INSERT INTO subcircuit_modules_fts (module_id, domain, search_text) VALUES (?, ?, ?)')
        .run(moduleId, input.domain, ftsText);
      if (contentChanged || (existing && TRUST_RANK[finalTrust] < TRUST_RANK['verified'])) {
        this.db.prepare('DELETE FROM module_verification_receipts WHERE module_id = ?').run(moduleId);
      }
      if (manageTx) this.db.exec('COMMIT');
    } catch (err) {
      if (manageTx) {
        try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      }
      throw err;
    }

    const saved = this.getModule(moduleId)!;
    return { module: saved, created, dedupedByTopology };
  }

  getModule(moduleId: string): SubcircuitModuleRecord | null {
    const row = this.db
      .prepare('SELECT * FROM subcircuit_modules WHERE module_id = ?')
      .get(moduleId) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  /**
   * Direct unreceipted trust mutation is restricted to demotions (`candidate` / `community_verified`).
   * Elevating to `verified` or `board_proven` MUST go through the atomic `commitVerifiedModule` transaction.
   */
  promoteTrust(moduleId: string, trust: ModuleTrustLevel): boolean {
    if (trust === 'verified' || trust === 'board_proven') {
      return false;
    }
    const manageTx = !this.inBatchTx;
    if (manageTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT trust_level FROM subcircuit_modules WHERE module_id = ?')
        .get(moduleId) as { trust_level?: string } | undefined;
      if (!existing) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const res = this.db
        .prepare('UPDATE subcircuit_modules SET trust_level = ?, updated_at = ? WHERE module_id = ?')
        .run(trust, Date.now(), moduleId);
      if (trust === 'candidate' || trust === 'community_verified') {
        this.db.prepare('DELETE FROM module_verification_receipts WHERE module_id = ?').run(moduleId);
      }
      this.db.exec('COMMIT');
      return Number(res.changes ?? 0) > 0;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  /**
   * Voyager-style atomic `VerificationReceipt` gate (`wave5_s3` §3.2):
   * Promotes a module to `verified` (or `board_proven` when BOM-matched `checks.boardEvidence` is provided)
   * inside a single `BEGIN IMMEDIATE` transaction that re-reads the module, verifies `sourceContentHash === content_hash`,
   * enforces `WHERE module_id = ? AND content_hash = ?` with `changes === 1`, and writes the receipt atomically.
   * Re-committing an identical valid receipt is idempotent ONLY when both the target trust and same-revision receipt exist.
   */
  commitVerifiedModule(receipt: VerificationReceipt): CommitVerifiedModuleResult {
    const moduleId = String(receipt?.moduleId ?? '').trim();
    if (!moduleId) return { ok: false, promoted: false, reason: 'missing_module_id' };

    const desiredTrust: 'verified' | 'board_proven' =
      receipt.targetTrust === 'board_proven' ? 'board_proven' : 'verified';

    if (receipt.verdict !== 'pass') {
      const cur = this.getModule(moduleId);
      return { ok: false, promoted: false, ...(cur ? { trust_level: cur.trust_level } : {}), reason: 'verdict_not_pass' };
    }
    if (
      typeof receipt.attempts !== 'number' ||
      !Number.isInteger(receipt.attempts) ||
      receipt.attempts < 1 ||
      receipt.attempts > MAX_VERIFICATION_ATTEMPTS
    ) {
      const cur = this.getModule(moduleId);
      return {
        ok: false,
        promoted: false,
        ...(cur ? { trust_level: cur.trust_level } : {}),
        reason: `attempts_out_of_range (must be integer 1..${MAX_VERIFICATION_ATTEMPTS})`,
      };
    }
    if (!receipt.sourceContentHash || !String(receipt.sourceContentHash).trim()) {
      const cur = this.getModule(moduleId);
      return {
        ok: false,
        promoted: false,
        ...(cur ? { trust_level: cur.trust_level } : {}),
        reason: 'content_hash_mismatch',
      };
    }

    const checks = receipt.checks;
    const failedChecks: string[] = [];
    if (!checks || checks.yamlParsed !== true) failedChecks.push('yamlParsed');
    if (!checks || checks.circuitValidated !== true) failedChecks.push('circuitValidated');
    if (!checks || checks.electricalVerified !== true) failedChecks.push('electricalVerified');
    if (!checks || checks.livePartsVerified !== true) failedChecks.push('livePartsVerified');
    if (!checks || checks.portsClosed !== true) failedChecks.push('portsClosed');
    if (failedChecks.length > 0) {
      const cur = this.getModule(moduleId);
      return {
        ok: false,
        promoted: false,
        ...(cur ? { trust_level: cur.trust_level } : {}),
        reason: `missing_checks: ${failedChecks.join(', ')}`,
      };
    }

    let effectiveBoardEvidenceHash: string | undefined;
    if (desiredTrust === 'board_proven') {
      if (typeof checks.boardEvidence !== 'string' || !checks.boardEvidence.trim()) {
        const cur = this.getModule(moduleId);
        return {
          ok: false,
          promoted: false,
          ...(cur ? { trust_level: cur.trust_level } : {}),
          reason: 'missing_board_evidence',
        };
      }
      const hashFromChecks =
        typeof checks.boardEvidenceContentHash === 'string' ? checks.boardEvidenceContentHash.trim() : '';
      const hashFromReceipt =
        typeof receipt.boardEvidenceContentHash === 'string' ? receipt.boardEvidenceContentHash.trim() : '';
      if (hashFromChecks && hashFromReceipt && hashFromChecks !== hashFromReceipt) {
        const cur = this.getModule(moduleId);
        return {
          ok: false,
          promoted: false,
          ...(cur ? { trust_level: cur.trust_level } : {}),
          reason: 'board_evidence_content_hash_mismatch',
        };
      }
      const boundBoardHash = hashFromChecks || hashFromReceipt;
      if (!boundBoardHash) {
        const cur = this.getModule(moduleId);
        return {
          ok: false,
          promoted: false,
          ...(cur ? { trust_level: cur.trust_level } : {}),
          reason: 'missing_board_evidence_content_hash',
        };
      }
      if (boundBoardHash !== receipt.sourceContentHash) {
        const cur = this.getModule(moduleId);
        return {
          ok: false,
          promoted: false,
          ...(cur ? { trust_level: cur.trust_level } : {}),
          reason: 'board_evidence_content_hash_mismatch',
        };
      }
      effectiveBoardEvidenceHash = boundBoardHash;
    }

    const manageTx = !this.inBatchTx;
    if (manageTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT module_id, content_hash, trust_level FROM subcircuit_modules WHERE module_id = ?')
        .get(moduleId) as { module_id: string; content_hash: string; trust_level: ModuleTrustLevel } | undefined;
      if (!row) {
        this.db.exec('ROLLBACK');
        return { ok: false, promoted: false, reason: 'module_not_found' };
      }
      if (row.content_hash !== receipt.sourceContentHash) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          promoted: false,
          trust_level: row.trust_level,
          reason: 'content_hash_mismatch',
        };
      }
      if (desiredTrust === 'board_proven' && effectiveBoardEvidenceHash !== row.content_hash) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          promoted: false,
          trust_level: row.trust_level,
          reason: 'board_evidence_content_hash_mismatch',
        };
      }

      const existingValid = this.hasValidReceiptForHash(moduleId, row.content_hash, desiredTrust);
      if (existingValid && TRUST_RANK[row.trust_level] >= TRUST_RANK[desiredTrust]) {
        this.db.exec('ROLLBACK');
        return { ok: true, promoted: false, idempotent: true, trust_level: row.trust_level };
      }

      const nextTrust: ModuleTrustLevel =
        TRUST_RANK[row.trust_level] > TRUST_RANK[desiredTrust] &&
        this.hasValidReceiptForHash(moduleId, row.content_hash, 'board_proven')
          ? row.trust_level
          : desiredTrust;

      const upd = this.db
        .prepare(
          'UPDATE subcircuit_modules SET trust_level = ?, updated_at = ? WHERE module_id = ? AND content_hash = ?',
        )
        .run(nextTrust, Date.now(), moduleId, receipt.sourceContentHash);
      if (Number(upd.changes ?? 0) !== 1) {
        this.db.exec('ROLLBACK');
        return {
          ok: false,
          promoted: false,
          trust_level: row.trust_level,
          reason: 'concurrent_content_hash_conflict',
        };
      }

      const normalizedReceipt: VerificationReceipt = {
        ...receipt,
        targetTrust: desiredTrust,
        ...(effectiveBoardEvidenceHash
          ? {
              boardEvidenceContentHash: effectiveBoardEvidenceHash,
              checks: {
                ...receipt.checks,
                boardEvidenceContentHash: effectiveBoardEvidenceHash,
              },
            }
          : {}),
      };

      this.db
        .prepare(
          `INSERT OR REPLACE INTO module_verification_receipts (
            module_id, source_content_hash, verifier_version, receipt_json, created_at
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          moduleId,
          receipt.sourceContentHash,
          String(receipt.verifierVersion || 'v4'),
          JSON.stringify(normalizedReceipt),
          Number.isFinite(receipt.createdAt) ? receipt.createdAt : Date.now(),
        );
      this.db.exec('COMMIT');
      return { ok: true, promoted: true, idempotent: false, trust_level: nextTrust };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  /** Alias for `commitVerifiedModule` enforcing the same atomic `BEGIN IMMEDIATE` verification transaction. */
  recordVerificationReceipt(receipt: VerificationReceipt): CommitVerifiedModuleResult {
    return this.commitVerifiedModule(receipt);
  }

  getVerificationReceipt(moduleId: string): VerificationReceipt | null {
    const row = this.db
      .prepare(
        `SELECT r.receipt_json
         FROM module_verification_receipts r
         JOIN subcircuit_modules m
           ON m.module_id = r.module_id AND m.content_hash = r.source_content_hash
         WHERE r.module_id = ?
         ORDER BY r.created_at DESC
         LIMIT 1`,
      )
      .get(moduleId) as { receipt_json?: string } | undefined;
    return row?.receipt_json ? safeJson<VerificationReceipt | null>(row.receipt_json, null) : null;
  }

  /**
   * 就地更新模组元信息（同步刷新 FTS5）。
   * - 空 PATCH 不修改 content_hash 与信任等级；
   * - 任何内容/rails/interfaces 变更统一按规范化哈希重算、强制降级为 candidate 并作废旧票据；
   * - 严禁通过 PATCH 无回执提升至 verified / board_proven（须走 commitVerifiedModule 原子事务）。
   */
  patchModule(
    moduleId: string,
    patch: {
      title?: string;
      domain?: ModuleDomain;
      summary?: string;
      key_tradeoffs?: string;
      trust_level?: ModuleTrustLevel;
      input_rails?: string[];
      output_rails?: string[];
      interfaces?: string[];
    },
  ): SubcircuitModuleRecord | null {
    const manageTx = !this.inBatchTx;
    if (manageTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      const rawRow = this.db
        .prepare('SELECT * FROM subcircuit_modules WHERE module_id = ?')
        .get(moduleId) as Record<string, unknown> | undefined;
      if (!rawRow) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const existing = this.rowToRecord(rawRow);
      const title = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : existing.title;
      const domain = patch.domain ?? existing.domain;
      const summary = typeof patch.summary === 'string' ? patch.summary.trim() : existing.summary;
      const keyTradeoffs =
        typeof patch.key_tradeoffs === 'string' ? patch.key_tradeoffs.trim() : existing.key_tradeoffs;
      const inputRails = Array.isArray(patch.input_rails)
        ? normalizeStringList(patch.input_rails)
        : existing.input_rails;
      const outputRails = Array.isArray(patch.output_rails)
        ? normalizeStringList(patch.output_rails)
        : existing.output_rails;
      const interfaces = Array.isArray(patch.interfaces)
        ? normalizeStringList(patch.interfaces)
        : existing.interfaces;

      const prevCanonical = computeCanonicalModuleContentPayload({
        title: existing.title,
        domain: existing.domain,
        summary: existing.summary,
        key_tradeoffs: existing.key_tradeoffs,
        input_rails: existing.input_rails,
        output_rails: existing.output_rails,
        interfaces: existing.interfaces,
        blueprint: existing.blueprint,
      });
      const nextCanonical = computeCanonicalModuleContentPayload({
        title,
        domain,
        summary,
        key_tradeoffs: keyTradeoffs,
        input_rails: inputRails,
        output_rails: outputRails,
        interfaces,
        blueprint: existing.blueprint,
      });
      const contentChanged = prevCanonical !== nextCanonical;

      const contentHash = contentChanged
        ? crypto.createHash('sha256').update(nextCanonical).digest('hex')
        : existing.content_hash;

      let trustLevel: ModuleTrustLevel;
      if (contentChanged) {
        // Content change ALWAYS demotes to candidate and invalidates old receipts.
        trustLevel = 'candidate';
      } else {
        // Validate existing high trust actually has a matching receipt for existing.content_hash.
        let validPrevTrust: ModuleTrustLevel = existing.trust_level;
        if (validPrevTrust === 'board_proven' && !this.hasValidReceiptForHash(moduleId, existing.content_hash, 'board_proven')) {
          validPrevTrust = this.hasValidReceiptForHash(moduleId, existing.content_hash, 'verified') ? 'verified' : 'candidate';
        } else if (validPrevTrust === 'verified' && !this.hasValidReceiptForHash(moduleId, existing.content_hash, 'verified')) {
          validPrevTrust = 'candidate';
        }

        if (!patch.trust_level) {
          trustLevel = validPrevTrust;
        } else if (patch.trust_level === 'verified' || patch.trust_level === 'board_proven') {
          // PATCH NEVER grants or elevates unreceipted high trust.
          trustLevel = validPrevTrust;
        } else if (TRUST_RANK[patch.trust_level] < TRUST_RANK[validPrevTrust]) {
          trustLevel = patch.trust_level;
        } else if (patch.trust_level === 'community_verified' && validPrevTrust === 'candidate') {
          trustLevel = 'community_verified';
        } else {
          trustLevel = validPrevTrust;
        }
      }

      if (!contentChanged && trustLevel === existing.trust_level) {
        // True no-op PATCH: preserve exact content_hash, trust_level, and timestamps untouched.
        this.db.exec('ROLLBACK');
        return existing;
      }

      const ftsText = buildModuleFtsText({
        title,
        domain,
        summary,
        key_tradeoffs: keyTradeoffs,
        input_rails: inputRails,
        output_rails: outputRails,
        interfaces,
        core_lcsc_ids: existing.core_lcsc_ids,
        blueprint: existing.blueprint,
      });
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE subcircuit_modules SET
            title = ?, domain = ?, summary = ?, key_tradeoffs = ?,
            input_rails = ?, output_rails = ?, interfaces = ?,
            trust_level = ?, content_hash = ?, updated_at = ?
           WHERE module_id = ?`,
        )
        .run(
          title,
          domain,
          summary,
          keyTradeoffs,
          JSON.stringify(inputRails),
          JSON.stringify(outputRails),
          JSON.stringify(interfaces),
          trustLevel,
          contentHash,
          now,
          moduleId,
        );
      this.db.prepare('DELETE FROM subcircuit_modules_fts WHERE module_id = ?').run(moduleId);
      this.db
        .prepare('INSERT INTO subcircuit_modules_fts (module_id, domain, search_text) VALUES (?, ?, ?)')
        .run(moduleId, domain, ftsText);
      if (contentChanged || TRUST_RANK[trustLevel] < TRUST_RANK['verified']) {
        this.db.prepare('DELETE FROM module_verification_receipts WHERE module_id = ?').run(moduleId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return this.getModule(moduleId);
  }

  deleteModule(moduleId: string): boolean {
    const id = String(moduleId ?? '').trim();
    if (!id) return false;
    const manageTx = !this.inBatchTx;
    if (manageTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM module_verification_receipts WHERE module_id = ?').run(id);
      this.db.prepare('DELETE FROM subcircuit_modules_fts WHERE module_id = ?').run(id);
      const res = this.db.prepare('DELETE FROM subcircuit_modules WHERE module_id = ?').run(id);
      this.db.exec('COMMIT');
      return Number(res.changes ?? 0) > 0;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  searchModules(opts: {
    query?: string;
    domain?: ModuleDomain;
    min_trust?: ModuleTrustLevel;
    limit?: number;
  } = {}): Array<{ module: SubcircuitModuleRecord; score: number }> {
    const limit = Math.max(1, Math.min(20, Number(opts.limit ?? 5)));
    const minRank = opts.min_trust ? TRUST_RANK[opts.min_trust] : 0;
    const q = String(opts.query ?? '').trim();

    let rows: Array<Record<string, unknown>> = [];
    if (q) {
      const ftsQ = toFtsQuery(q);
      if (ftsQ) {
        try {
          rows = (
            opts.domain
              ? this.db
                  .prepare(
                    `SELECT m.*, bm25(subcircuit_modules_fts) AS rank_score
                     FROM subcircuit_modules_fts f
                     JOIN subcircuit_modules m ON m.module_id = f.module_id
                     WHERE f.domain = ? AND subcircuit_modules_fts MATCH ?
                     ORDER BY rank_score ASC LIMIT 40`,
                  )
                  .all(opts.domain, ftsQ)
              : this.db
                  .prepare(
                    `SELECT m.*, bm25(subcircuit_modules_fts) AS rank_score
                     FROM subcircuit_modules_fts f
                     JOIN subcircuit_modules m ON m.module_id = f.module_id
                     WHERE subcircuit_modules_fts MATCH ?
                     ORDER BY rank_score ASC LIMIT 40`,
                  )
                  .all(ftsQ)
          ) as Array<Record<string, unknown>>;
        } catch {
          rows = [];
        }
      }
      if (rows.length === 0) {
        const like = `%${q.toLowerCase()}%`;
        rows = (
          opts.domain
            ? this.db
                .prepare(
                  `SELECT * FROM subcircuit_modules
                   WHERE domain = ? AND (LOWER(title) LIKE ? OR LOWER(summary) LIKE ? OR LOWER(core_lcsc_ids) LIKE ?)
                   LIMIT 40`,
                )
                .all(opts.domain, like, like, like)
            : this.db
                .prepare(
                  `SELECT * FROM subcircuit_modules
                   WHERE LOWER(title) LIKE ? OR LOWER(summary) LIKE ? OR LOWER(core_lcsc_ids) LIKE ?
                   LIMIT 40`,
                )
                .all(like, like, like)
        ) as Array<Record<string, unknown>>;
      }
    } else {
      rows = (
        opts.domain
          ? this.db
              .prepare('SELECT * FROM subcircuit_modules WHERE domain = ? ORDER BY updated_at DESC LIMIT 40')
              .all(opts.domain)
          : this.db.prepare('SELECT * FROM subcircuit_modules ORDER BY updated_at DESC LIMIT 40').all()
      ) as Array<Record<string, unknown>>;
    }

    return rows
      .map((r) => {
        const mod = this.rowToRecord(r);
        // SQLite FTS5 bm25() 越负越相关，absRank / (1 + absRank) 随相关性单调递增
        const absRank =
          typeof r.rank_score === 'number' && Number.isFinite(r.rank_score) ? Math.abs(r.rank_score) : 0;
        const bm = typeof r.rank_score === 'number' ? absRank / (1 + absRank) : 0.45;
        const trustBoost = TRUST_RANK[mod.trust_level] * 0.08;
        return { module: mod, score: Number(Math.min(1, bm + trustBoost).toFixed(4)) };
      })
      .filter((x) => TRUST_RANK[x.module.trust_level] >= minRank)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** 列出当前可用子电路模组（供混合向量召回按需增量索引与过滤）。 */
  listModules(opts: { domain?: ModuleDomain; min_trust?: ModuleTrustLevel; limit?: number } = {}): SubcircuitModuleRecord[] {
    const limit = Math.max(1, Math.min(200, Number(opts.limit ?? 100)));
    const minRank = opts.min_trust ? TRUST_RANK[opts.min_trust] : 0;
    const rows = (
      opts.domain
        ? this.db
            .prepare('SELECT * FROM subcircuit_modules WHERE domain = ? ORDER BY updated_at DESC LIMIT ?')
            .all(opts.domain, limit)
        : this.db.prepare('SELECT * FROM subcircuit_modules ORDER BY updated_at DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>;
    return rows
      .map((r) => this.rowToRecord(r))
      .filter((m) => TRUST_RANK[m.trust_level] >= minRank);
  }

  /**
   * 实例化子电路模块：
   * 1. 默认按已占用位号每前缀连续顺延分配（如已有 U1/R1~R3/C1~C5 → 自动分配 U2 / R4 / C6）；仅显式传入 ref_block_start >= 100 时才按百位段分配；
   * 2. 调用实时核验器检查库存/价格/UUID（绝不信任历史静态库存）；
   * 3. 缺货时自动联动库 1/2：被动件查同规格基础库替身，核心 IC 拉 5–8 条选型雷达。
   */
  async instantiateModule(
    moduleId: string,
    opts: {
      ref_block_start?: number;
      existing_refs?: string[];
      verifyLiveParts?: (
        lcscIds: string[],
      ) => Promise<
        Map<string, { stock: number | null; library_type?: string; eda_device_uuid?: string }>
      >;
      catalogStore?: ReturnType<typeof getLcscCatalogStore>;
    } = {},
  ): Promise<InstantiateModuleResult> {
    const mod = this.getModule(moduleId);
    if (!mod) {
      throw new Error(`Subcircuit module not found: ${moduleId}`);
    }

    const refMap: Record<string, string> = {};
    let blockStart = 0;

    if (typeof opts.ref_block_start === 'number' && Number.isFinite(opts.ref_block_start) && opts.ref_block_start >= 100) {
      // 仅在调用方显式指定百位段时启用分段模式
      const usedHundreds = new Set<number>();
      for (const ref of opts.existing_refs ?? []) {
        const m = /(\d+)$/.exec(ref.trim());
        if (m) {
          const n = Number(m[1]);
          if (n >= 100) usedHundreds.add(Math.floor(n / 100) * 100);
        }
      }
      blockStart = Math.floor(opts.ref_block_start / 100) * 100;
      while (usedHundreds.has(blockStart)) {
        blockStart += 100;
      }
      const prefixCounter = new Map<string, number>();
      for (const c of mod.blueprint.components) {
        const m = /^([A-Za-z]+)\$?(\d+)?/.exec(c.ref.trim());
        const prefix = (m ? m[1] : 'X').toUpperCase();
        const idx = (prefixCounter.get(prefix) ?? 0) + 1;
        prefixCounter.set(prefix, idx);
        refMap[c.ref] = `${prefix}${blockStart + idx}`;
      }
    } else {
      // 默认全局连续顺延（每前缀从 max + 1 起，跳过已占用号，彻底消除 100/200/300 空洞与冗余字符）
      const occupiedByPrefix = new Map<string, Set<number>>();
      const maxByPrefix = new Map<string, number>();
      for (const rawRef of opts.existing_refs ?? []) {
        const m = /^([A-Za-z]+)(\d+)$/.exec(rawRef.trim());
        if (!m) continue;
        const prefix = m[1].toUpperCase();
        const num = Number(m[2]);
        if (!Number.isFinite(num) || num <= 0) continue;
        let set = occupiedByPrefix.get(prefix);
        if (!set) {
          set = new Set<number>();
          occupiedByPrefix.set(prefix, set);
        }
        set.add(num);
        if (num > (maxByPrefix.get(prefix) ?? 0)) {
          maxByPrefix.set(prefix, num);
        }
      }
      const nextByPrefix = new Map<string, number>();
      for (const c of mod.blueprint.components) {
        const m = /^([A-Za-z]+)\$?(\d+)?/.exec(c.ref.trim());
        const prefix = (m ? m[1] : 'X').toUpperCase();
        const occupied = occupiedByPrefix.get(prefix);
        let candidate = nextByPrefix.get(prefix) ?? ((maxByPrefix.get(prefix) ?? 0) + 1);
        while (occupied?.has(candidate)) {
          candidate += 1;
        }
        nextByPrefix.set(prefix, candidate + 1);
        refMap[c.ref] = `${prefix}${candidate}`;
      }
    }

    // 实时核验所有涉及的 LCSC 料号
    const lcscIds = Array.from(
      new Set(mod.blueprint.components.map((c) => c.lcsc).filter((id): id is string => Boolean(id))),
    );
    const liveMap = opts.verifyLiveParts ? await opts.verifyLiveParts(lcscIds) : new Map();
    const catalog = opts.catalogStore ?? (() => {
      try {
        return getLcscCatalogStore();
      } catch {
        return null;
      }
    })();

    const warnings: string[] = [];
    const instantiatedComponents: InstantiatedComponent[] = mod.blueprint.components.map((c) => {
      const concreteRef = refMap[c.ref] ?? c.ref;
      const live = c.lcsc ? liveMap.get(c.lcsc) : undefined;
      const stock = live ? live.stock : null;
      const outOfStock = live !== undefined && (stock === null || stock <= 0);
      const isCore = Boolean(c.is_core || !isPassiveRef(c.ref));

      let passiveSubs: InstantiatedComponent['suggested_passive_substitutes'];
      let icRadar: RadarNeighborItem[] | undefined;

      if (outOfStock && catalog) {
        if (!isCore && c.passive_spec) {
          const catAlias = c.passive_spec.kind;
          const filters = [];
          const valKey =
            catAlias === 'capacitor'
              ? 'capacitance'
              : catAlias === 'resistor'
                ? 'resistance'
                : 'inductance';
          filters.push({ param: valKey, op: '=' as const, value: c.passive_spec.value });
          if (c.passive_spec.voltage_min) {
            filters.push({ param: 'voltage_rating', op: '>=' as const, value: c.passive_spec.voltage_min });
          }
          if (c.passive_spec.dielectric) {
            filters.push({ param: 'temp_coeff', op: '=' as const, value: c.passive_spec.dielectric });
          }
          const q = catalog.queryCatalog({
            catalog: catAlias,
            package: c.passive_spec.package || c.pkg,
            in_stock_only: true,
            filters,
            limit: 4,
          });
          if (q.results.length > 0) {
            passiveSubs = q.results.map((r) => ({
              lcsc_id: r.lcsc_id,
              mpn: r.model,
              package: r.package,
              library_type: r.library_type,
              stock: r.stock,
            }));
          }
          warnings.push(`${concreteRef} (${c.lcsc}) 实时缺货，已从本地参数库检索同规格在库替身`);
        } else if (isCore && c.lcsc) {
          const radar = catalog.getRelatedRadar(c.lcsc, { limit: 6 });
          if (radar.length > 0) icRadar = radar;
          warnings.push(`${concreteRef} (${c.lcsc}) 核心 IC 缺货，已附带选型雷达供 Agent 决策并查手册确认`);
        }
      }

      return {
        ...c,
        template_ref: c.ref,
        ref: concreteRef,
        ...(live?.eda_device_uuid ? { eda_device_uuid: live.eda_device_uuid } : {}),
        ...(live ? { live_stock: stock, live_library_type: live.library_type } : {}),
        ...(outOfStock ? { out_of_stock: true } : {}),
        ...(passiveSubs ? { suggested_passive_substitutes: passiveSubs } : {}),
        ...(icRadar ? { suggested_ic_radar: icRadar } : {}),
      };
    });

    const instantiatedNets: Record<string, string[]> = {};
    for (const [net, pins] of Object.entries(mod.blueprint.nets ?? {})) {
      instantiatedNets[net] = (pins ?? []).map((p) => {
        const dot = p.indexOf('.');
        if (dot < 0) return p;
        const tplRef = p.slice(0, dot);
        return `${refMap[tplRef] ?? tplRef}.${p.slice(dot + 1)}`;
      });
    }

    const instantiatedHints: ModuleLayoutHint[] = mod.layout_hints.map((h) => ({
      ...h,
      ref: refMap[h.ref] ?? h.ref,
    }));

    this.db
      .prepare('UPDATE subcircuit_modules SET use_count = use_count + 1, updated_at = ? WHERE module_id = ?')
      .run(Date.now(), mod.module_id);

    return {
      ok: true,
      module_id: mod.module_id,
      title: mod.title,
      ref_block_start: blockStart,
      ref_map: refMap,
      ports: mod.blueprint.ports,
      components: instantiatedComponents,
      nets: instantiatedNets,
      design_notes: mod.blueprint.design_notes ?? [],
      layout_hints: instantiatedHints,
      warnings,
    };
  }
}

let singletonSubcircuitStore: { key: string; store: SubcircuitStore } | null = null;
let subcircuitStoreLeaseCount = 0;

export function getSubcircuitStore(): SubcircuitStore {
  const key = resolveMemoryDir();
  if (!singletonSubcircuitStore || singletonSubcircuitStore.key !== key || singletonSubcircuitStore.store.isClosed()) {
    try {
      singletonSubcircuitStore?.store.close();
    } catch {
      // ignore
    }
    singletonSubcircuitStore = {
      key,
      store: new SubcircuitStore({ memoryDir: key, seedDefaults: true }),
    };
  }
  return singletonSubcircuitStore.store;
}

/**
 * V2-P1-03: Reference-counted ownership lease for the shared process-wide SubcircuitStore.
 * When multiple daemon instances share one Node process, closing instance A releases its lease
 * without prematurely closing the SQLite connection still held by instance B; the shared DB is
 * closed immediately when the last lease is released.
 */
export function acquireSubcircuitStoreLease(): () => void {
  subcircuitStoreLeaseCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseSubcircuitStoreLease();
  };
}

export function releaseSubcircuitStoreLease(): void {
  subcircuitStoreLeaseCount = Math.max(0, subcircuitStoreLeaseCount - 1);
  if (subcircuitStoreLeaseCount === 0) {
    closeSubcircuitStore({ force: true });
  }
}

export function getSubcircuitStoreLeaseCount(): number {
  return subcircuitStoreLeaseCount;
}

export function commitVerifiedModule(
  receipt: VerificationReceipt,
  store?: SubcircuitStore,
): CommitVerifiedModuleResult {
  return (store ?? getSubcircuitStore()).commitVerifiedModule(receipt);
}

export function recordVerificationReceipt(
  receipt: VerificationReceipt,
  store?: SubcircuitStore,
): CommitVerifiedModuleResult {
  return commitVerifiedModule(receipt, store);
}

export function resetSubcircuitStore(opts: { force?: boolean } = {}): void {
  if (!opts.force && subcircuitStoreLeaseCount > 0) {
    return;
  }
  if (opts.force) {
    subcircuitStoreLeaseCount = 0;
  }
  try {
    singletonSubcircuitStore?.store.close();
  } catch {
    // ignore
  }
  singletonSubcircuitStore = null;
}

export function closeSubcircuitStore(opts: { force?: boolean } = {}): void {
  resetSubcircuitStore(opts);
}
