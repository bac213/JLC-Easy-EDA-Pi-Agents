import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import {
  parseCircuitYaml,
  parsePlanYaml,
  stringifyCircuitYaml,
  stringifyPlanYaml,
  type AgentRole,
  type CircuitYaml,
  type PlanYaml,
} from '@eda-pi/protocol';
import { enqueueCatalogWriteThrough, getCachedPartMeta } from './partsService.js';
import { getPartsMemoryService, resetPartsMemoryService } from './partsMemoryService.js';
import { normalizeLcscId } from './partsMemoryStore.js';
import {
  acquireLessonSkillStoreLease,
  getLessonSkillStore,
  releaseLessonSkillStoreLease,
  resetLessonSkillStore,
} from './lessonSkillStore.js';
import {
  acquireSubcircuitStoreLease,
  closeSubcircuitStore,
  getSubcircuitStore,
  releaseSubcircuitStoreLease,
  type ModuleDomain,
  type ModuleTrustLevel,
  type VerificationReceipt,
  type VerificationReceiptChecks,
} from './subcircuitStore.js';
import {
  evaluateRagPackGate,
  packDualRag,
  type RagCandidate,
  type RagPack,
  type RagPackBudget,
  type RagPackGateDecision,
} from './dualRagPacker.js';
import type { ElectricalVerdict, ElectricalVerifyBatchResponse } from './electricalVerify.js';
import { readCustomLibraryManifestSync } from './edaLibraryBuildService.js';
import { clearToolsConfigCache, readToolsConfig } from './toolsConfig.js';

function inferSubcircuitDomain(title: string, ports: CircuitYaml['ports']): ModuleDomain {
  const text = `${title} ${(ports ?? []).map((p) => `${p.name} ${p.spec ?? ''}`).join(' ')}`.toLowerCase();
  if (/ldo|buck|boost|dcdc|dc-dc|电源|稳压|充电|pmic|vbus|vdd|3v3|5v|供电/.test(text)) return 'power';
  if (/usb|type-c|uart|rs485|can|spi|i2c|eth|rj45|接口|转串口|esd|保护/.test(text)) return 'interface';
  if (/mcu|stm32|gd32|esp32|rp2040|fpga|最小系统|主控/.test(text)) return 'mcu_min';
  if (/运放|adc|dac|滤波|模拟|音频|rf|射频|pll|晶振|时钟|tcxo|sdr/.test(text)) return 'analog';
  if (/电机|驱动|mos|半桥|继电器|led|背光|显示/.test(text)) return 'driver';
  if (/传感|温湿度|imu|陀螺|气压|电流采样|霍尔|sensor/.test(text)) return 'sensor';
  return 'other';
}

function inferRailsAndInterfaces(ports: CircuitYaml['ports']): {
  input_rails: string[];
  output_rails: string[];
  interfaces: string[];
} {
  const input_rails: string[] = [];
  const output_rails: string[] = [];
  const interfaces = new Set<string>();
  for (const p of ports ?? []) {
    const name = p.name.trim();
    const spec = (p.spec ?? '').trim();
    const combined = `${name} ${spec}`.toUpperCase();
    if (p.dir === 'power') {
      if (/GND|VSS/.test(combined)) continue;
      if (/VBUS|VIN|VBAT|IN|DC_IN/.test(name.toUpperCase())) input_rails.push(name);
      else output_rails.push(name);
    } else {
      for (const proto of ['USB', 'I2C', 'SPI', 'UART', 'CAN', 'RS485', 'SWD', 'JTAG', 'I2S', 'PWM', 'ADC']) {
        if (combined.includes(proto)) interfaces.add(proto);
      }
    }
  }
  return {
    input_rails: Array.from(new Set(input_rails)),
    output_rails: Array.from(new Set(output_rails)),
    interfaces: Array.from(interfaces),
  };
}

export interface ElectricalAssertionSummary {
  id?: string;
  metric?: string;
  verdict: ElectricalVerdict;
  missingEvidence?: string[];
}

export interface ElectricalEvidenceRef {
  /** Authoritative server-issued electrical verification record ID (via `recordServerElectricalEvidence`). */
  reportId?: string;
  projectDir?: string;
  taskId?: string;
  moduleId?: string;
  contentHash?: string;
  moduleContentHash?: string;
  overallVerdict: ElectricalVerdict;
  assertions?: ElectricalAssertionSummary[];
  tier1?: ElectricalVerifyBatchResponse['tier1'];
  tier2Evaluation?: ElectricalVerifyBatchResponse['tier2Evaluation'];
  tier2Mna?: ElectricalVerifyBatchResponse['tier2Mna'];
  missingEvidence?: string[];
  verifierVersion?: string;
  verifiedAt?: number;
  expiresAt?: number;
  report?: ElectricalVerifyBatchResponse;
}

export interface RecordedElectricalEvidence {
  reportId: string;
  projectDir?: string;
  taskId?: string;
  moduleId?: string;
  contentHash?: string;
  moduleContentHash?: string;
  circuitYamlHash?: string;
  overallVerdict: ElectricalVerdict;
  missingEvidence: string[];
  verifierVersion: string;
  verifiedAt: number;
  expiresAt: number;
  report: ElectricalVerifyBatchResponse;
}

export const VALID_LCSC_VERIFICATION_SOURCES: ReadonlySet<string> = new Set([
  'lcsc_api',
  'parts_memory_verified',
  'official_catalog',
  'lcsc_catalog_verified',
  'jlc_eda_live',
]);

export interface LcscVerifiedPartEvidence {
  lcsc: string;
  verified: boolean;
  eda_device_uuid?: string;
  mpn?: string;
  contentHash?: string;
  moduleContentHash?: string;
  in_stock?: boolean;
  stock?: number;
  verifiedAt?: number;
  expiresAt?: number;
  source?: string;
}

export interface HarvestedModuleInfo {
  module_id: string;
  title: string;
  created: boolean;
  deduped: boolean;
  trust_level?: ModuleTrustLevel;
  receipt_verified?: boolean;
  missingEvidence?: string[];
}

export interface HarvestPassedSubcircuitsOptions {
  /** Must be explicitly `'pass'` to qualify for receipt promotion (NEVER defaults to `'pass'`). */
  auditVerdict?: 'pass' | 'pass_with_warnings' | 'fail';
  /** Audit scope; when `'page'`, explicit `scopedTaskId` / task list is mandatory (never scans whole project). */
  auditScope?: 'page' | 'project';
  /** Legacy check overrides: explicit `false` can tighten/fail a check, but bare `true` NEVER bypasses missing evidence. */
  checks?: Partial<VerificationReceiptChecks>;
  /** Verifiable electrical report evidence bound to project/task/module/contentHash. */
  electricalReport?: ElectricalEvidenceRef;
  electricalReports?: ElectricalEvidenceRef[];
  /** Explicit per-part live LCSC verification evidence (regex `C\d+` alone is NEVER accepted). */
  lcsc_verified_parts?: LcscVerifiedPartEvidence[] | Record<string, LcscVerifiedPartEvidence>;
  /** Optional Dual-RAG U-shape evidence pack & human confirmation binding (P1-14). */
  ragPack?: RagPack;
  ragGateDecision?: RagPackGateDecision;
  ragHumanConfirmed?: boolean;
  ragConfirmedSnapshotVersion?: string;
  /** Optional evidence freshness TTL in ms when `verifiedAt` is supplied (default: 24h). */
  maxEvidenceAgeMs?: number;
  attempts?: number;
  verifierVersion?: string;
  /** Target high-trust level (`verified` default; `board_proven` requires BOM-matched `boardEvidence` + `boardEvidenceContentHash`). */
  targetTrust?: 'verified' | 'board_proven';
  /** Explicit BOM/content hash binding for `board_proven` (may also be placed on `checks.boardEvidenceContentHash`). */
  boardEvidenceContentHash?: string;
}

export interface HarvestPassedSubcircuitsResult {
  harvested: HarvestedModuleInfo[];
  warnings: string[];
  missingEvidence: string[];
}

const DEFAULT_EVIDENCE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SERVER_ELECTRICAL_EVIDENCE_ENTRIES = 512;
const serverElectricalEvidenceRegistry = new Map<string, RecordedElectricalEvidence>();

function sanitizeEvidenceId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_\-.]/g, '_').slice(0, 80);
}

/**
 * V2-P0-01: Record an authoritative server-side electrical verification result (e.g. from `/api/eda/sch/electrical-verify`)
 * so subsequent audit/harvest steps can verify `reportId` against server-captured facts rather than client claims.
 */
export function recordServerElectricalEvidence(params: {
  report: ElectricalVerifyBatchResponse;
  projectDir?: string;
  taskId?: string;
  moduleId?: string;
  contentHash?: string;
  moduleContentHash?: string;
  circuitYamlHash?: string;
  verifierVersion?: string;
  verifiedAt?: number;
  expiresAt?: number;
  reportId?: string;
}): RecordedElectricalEvidence {
  const now = typeof params.verifiedAt === 'number' && Number.isFinite(params.verifiedAt) ? params.verifiedAt : Date.now();
  const reportId =
    typeof params.reportId === 'string' && params.reportId.trim()
      ? sanitizeEvidenceId(params.reportId.trim())
      : `elec_${crypto.randomBytes(8).toString('hex')}`;
  const record: RecordedElectricalEvidence = {
    reportId,
    ...(params.projectDir ? { projectDir: path.resolve(params.projectDir) } : {}),
    ...(params.taskId?.trim() ? { taskId: params.taskId.trim() } : {}),
    ...(params.moduleId?.trim() ? { moduleId: params.moduleId.trim() } : {}),
    ...(params.contentHash?.trim() ? { contentHash: params.contentHash.trim() } : {}),
    ...(params.moduleContentHash?.trim() ? { moduleContentHash: params.moduleContentHash.trim() } : {}),
    ...(params.circuitYamlHash?.trim() ? { circuitYamlHash: params.circuitYamlHash.trim() } : {}),
    overallVerdict: params.report.overallVerdict,
    missingEvidence: Array.isArray(params.report.missingEvidence) ? [...params.report.missingEvidence] : [],
    verifierVersion: params.verifierVersion?.trim() || 'electrical-verify-v4',
    verifiedAt: now,
    expiresAt:
      typeof params.expiresAt === 'number' && Number.isFinite(params.expiresAt)
        ? params.expiresAt
        : now + DEFAULT_EVIDENCE_TTL_MS,
    report: params.report,
  };
  if (serverElectricalEvidenceRegistry.size >= MAX_SERVER_ELECTRICAL_EVIDENCE_ENTRIES) {
    const oldestKey = serverElectricalEvidenceRegistry.keys().next().value;
    if (oldestKey) serverElectricalEvidenceRegistry.delete(oldestKey);
  }
  serverElectricalEvidenceRegistry.set(reportId, record);

  if (record.projectDir) {
    try {
      const evDir = path.join(record.projectDir, '.eda-agent', 'evidence', 'electrical');
      fsSync.mkdirSync(evDir, { recursive: true });
      fsSync.writeFileSync(path.join(evDir, `${reportId}.json`), JSON.stringify(record, null, 2) + '\n', 'utf8');
    } catch {
      // in-memory registry still retains authoritative record
    }
  }
  return record;
}

export function getServerElectricalEvidence(reportId: string, projectDir?: string): RecordedElectricalEvidence | null {
  const safeId = sanitizeEvidenceId(String(reportId ?? '').trim());
  if (!safeId) return null;
  const mem = serverElectricalEvidenceRegistry.get(safeId);
  if (mem) return mem;
  if (projectDir) {
    try {
      const evPath = path.join(path.resolve(projectDir), '.eda-agent', 'evidence', 'electrical', `${safeId}.json`);
      if (fsSync.existsSync(evPath)) {
        const parsed = JSON.parse(fsSync.readFileSync(evPath, 'utf8')) as RecordedElectricalEvidence;
        if (parsed && parsed.reportId === safeId && parsed.report) {
          serverElectricalEvidenceRegistry.set(safeId, parsed);
          return parsed;
        }
      }
    } catch {
      // ignore corrupted/unreadable file
    }
  }
  return null;
}

export function clearServerElectricalEvidence(): void {
  serverElectricalEvidenceRegistry.clear();
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isEvidenceExpired(
  verifiedAt: number | undefined,
  expiresAt: number | undefined,
  now: number,
  maxAgeMs: number,
): boolean {
  if (typeof expiresAt === 'number') {
    if (!Number.isFinite(expiresAt) || expiresAt < now) return true;
  }
  if (typeof verifiedAt === 'number') {
    if (!Number.isFinite(verifiedAt) || verifiedAt > now + 60_000) return true;
    if (now - verifiedAt > maxAgeMs) return true;
  }
  return false;
}

function normalizeVerifiedPartsLookup(
  raw?: LcscVerifiedPartEvidence[] | Record<string, LcscVerifiedPartEvidence>,
): Map<string, LcscVerifiedPartEvidence> {
  const map = new Map<string, LcscVerifiedPartEvidence>();
  if (!raw) return map;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object' || typeof item.lcsc !== 'string') continue;
      const id = normalizeLcscId(item.lcsc);
      if (/^C\d+$/i.test(id)) map.set(id, { ...item, lcsc: id });
    }
  } else if (typeof raw === 'object') {
    for (const [k, item] of Object.entries(raw)) {
      if (!item || typeof item !== 'object') continue;
      const id = normalizeLcscId(typeof item.lcsc === 'string' && item.lcsc.trim() ? item.lcsc : k);
      if (/^C\d+$/i.test(id)) map.set(id, { ...item, lcsc: id });
    }
  }
  return map;
}

function validateTier1Reports(tier1: ElectricalVerifyBatchResponse['tier1'] | undefined): {
  present: boolean;
  ok: boolean;
  missing: string[];
} {
  if (!Array.isArray(tier1) || tier1.length === 0) {
    return { present: false, ok: false, missing: [] };
  }
  const missing: string[] = [];
  for (const t of tier1) {
    if (!t || typeof t !== 'object') {
      missing.push('electrical_tier1_incomplete_or_failed');
      continue;
    }
    if (t.verdict !== 'PASS') {
      missing.push('electrical_tier1_incomplete_or_failed');
      continue;
    }
    if (Array.isArray(t.missingEvidence) && t.missingEvidence.filter(Boolean).length > 0) {
      missing.push(...t.missingEvidence.filter(Boolean).map((m) => `electrical:${m}`));
      continue;
    }
    if (!Array.isArray(t.assertions) || t.assertions.length === 0) {
      missing.push('electrical_tier1_missing_assertions');
      continue;
    }
    const badAssertion = t.assertions.some(
      (a) =>
        !a ||
        typeof a !== 'object' ||
        a.verdict !== 'PASS' ||
        (Array.isArray(a.missingEvidence) && a.missingEvidence.filter(Boolean).length > 0),
    );
    if (badAssertion) {
      missing.push('electrical_tier1_assertion_failed');
    }
  }
  return { present: true, ok: missing.length === 0, missing };
}

function validateTier2Reports(
  tier2Evaluation: ElectricalVerifyBatchResponse['tier2Evaluation'] | undefined,
  tier2Mna: ElectricalVerifyBatchResponse['tier2Mna'] | undefined,
): { present: boolean; ok: boolean; missing: string[] } {
  if (!tier2Evaluation && !tier2Mna) {
    return { present: false, ok: false, missing: [] };
  }
  const missing: string[] = [];
  if (tier2Evaluation) {
    if (tier2Evaluation.verdict !== 'PASS') {
      missing.push('electrical_tier2_mna_not_pass');
    }
    if (Array.isArray(tier2Evaluation.missingEvidence) && tier2Evaluation.missingEvidence.filter(Boolean).length > 0) {
      missing.push(...tier2Evaluation.missingEvidence.filter(Boolean).map((m) => `electrical:${m}`));
    }
    if (!Array.isArray(tier2Evaluation.assertions) || tier2Evaluation.assertions.length === 0) {
      missing.push('electrical_tier2_missing_assertions');
    } else if (
      tier2Evaluation.assertions.some(
        (a) =>
          !a ||
          typeof a !== 'object' ||
          a.verdict !== 'PASS' ||
          (Array.isArray(a.missingEvidence) && a.missingEvidence.filter(Boolean).length > 0),
      )
    ) {
      missing.push('electrical_tier2_assertion_failed');
    }
  } else {
    missing.push('electrical_tier2_evaluation_missing');
  }
  if (tier2Mna && (!tier2Mna.ok || (Array.isArray(tier2Mna.missingEvidence) && tier2Mna.missingEvidence.filter(Boolean).length > 0))) {
    missing.push('electrical_tier2_mna_incomplete');
  }
  return { present: true, ok: missing.length === 0, missing };
}

function evaluateElectricalEvidence(params: {
  reports: ElectricalEvidenceRef[];
  projectDir: string;
  taskId: string;
  moduleId: string;
  moduleContentHash: string;
  circuitYamlHash: string;
  now: number;
  maxAgeMs: number;
}): { ok: boolean; missing: string[]; matchedVerdict?: string; matchedReportId?: string } {
  if (params.reports.length === 0) {
    return { ok: false, missing: ['electrical_report_missing'] };
  }
  const normProj = normalizePathForCompare(params.projectDir);
  const expectedModHash = params.moduleContentHash.toLowerCase();
  const expectedYamlHash = params.circuitYamlHash.toLowerCase();

  const missing: string[] = [];
  for (const rawRef of params.reports) {
    if (!rawRef || typeof rawRef !== 'object') {
      missing.push('electrical_report_invalid');
      continue;
    }

    // V2-P0-01 (strict): Electrical verification evidence MUST carry a non-empty server-issued reportId
    // that resolves to an authoritative record in the server ledger (memory or .eda-agent/evidence/electrical/<id>.json).
    // Client-supplied assertions / tier1 / tier2 / overallVerdict without a verified server reportId are ALWAYS rejected!
    const rawReportId = typeof rawRef.reportId === 'string' ? rawRef.reportId.trim() : '';
    if (!rawReportId) {
      missing.push('electrical_report_id_missing');
      const rawTask = typeof rawRef.taskId === 'string' ? rawRef.taskId.trim() : '';
      const rawMod = typeof rawRef.moduleId === 'string' ? rawRef.moduleId.trim() : '';
      if (!rawTask && !rawMod) {
        missing.push('electrical_report_missing_scope_binding');
      }
      continue;
    }

    const serverRec = getServerElectricalEvidence(rawReportId, params.projectDir);
    if (!serverRec || !serverRec.report || typeof serverRec.report !== 'object') {
      missing.push('electrical_report_id_not_found');
      continue;
    }

    const refErrors: string[] = [];

    // Never allow client claims to conflict with or backfill server-recorded scope/hash/verdict/report.
    if (
      typeof rawRef.projectDir === 'string' &&
      rawRef.projectDir.trim() &&
      serverRec.projectDir &&
      normalizePathForCompare(rawRef.projectDir) !== normalizePathForCompare(serverRec.projectDir)
    ) {
      refErrors.push('electrical_report_scope_mismatch');
    }
    if (
      typeof rawRef.taskId === 'string' &&
      rawRef.taskId.trim() &&
      serverRec.taskId &&
      rawRef.taskId.trim() !== serverRec.taskId
    ) {
      refErrors.push('electrical_report_scope_mismatch');
    }
    if (
      typeof rawRef.moduleId === 'string' &&
      rawRef.moduleId.trim() &&
      serverRec.moduleId &&
      rawRef.moduleId.trim() !== serverRec.moduleId
    ) {
      refErrors.push('electrical_report_scope_mismatch');
    }
    const clientHash = (rawRef.contentHash ?? rawRef.moduleContentHash ?? '').trim().toLowerCase();
    const serverHashCheck = (serverRec.contentHash ?? serverRec.moduleContentHash ?? serverRec.circuitYamlHash ?? '').trim().toLowerCase();
    if (clientHash && serverHashCheck && clientHash !== serverHashCheck) {
      refErrors.push('electrical_report_content_hash_mismatch');
    }

    // 1. Mandatory server-recorded scope/identity binding: projectDir + (taskId OR moduleId) matching current module.
    if (!serverRec.projectDir || normalizePathForCompare(serverRec.projectDir) !== normProj) {
      refErrors.push('electrical_report_scope_mismatch');
    }
    const refTaskId = typeof serverRec.taskId === 'string' ? serverRec.taskId.trim() : '';
    const refModuleId = typeof serverRec.moduleId === 'string' ? serverRec.moduleId.trim() : '';
    if (!refTaskId && !refModuleId) {
      refErrors.push('electrical_report_missing_scope_binding');
    } else {
      if (refTaskId && refTaskId !== params.taskId) {
        refErrors.push('electrical_report_scope_mismatch');
      }
      if (refModuleId && refModuleId !== params.moduleId) {
        refErrors.push('electrical_report_scope_mismatch');
      }
    }

    // 2. Mandatory server-recorded contentHash / moduleContentHash / circuitYamlHash binding to current module revision.
    const hashA = typeof serverRec.contentHash === 'string' ? serverRec.contentHash.trim().toLowerCase() : '';
    const hashB = typeof serverRec.moduleContentHash === 'string' ? serverRec.moduleContentHash.trim().toLowerCase() : '';
    const hashC = typeof serverRec.circuitYamlHash === 'string' ? serverRec.circuitYamlHash.trim().toLowerCase() : '';
    if (hashA && hashB && hashA !== hashB) {
      refErrors.push('electrical_report_content_hash_mismatch');
    }
    const boundHash = hashA || hashB || hashC;
    if (!boundHash) {
      refErrors.push('electrical_report_missing_content_hash');
    } else if (boundHash !== expectedModHash && boundHash !== expectedYamlHash) {
      refErrors.push('electrical_report_content_hash_mismatch');
    }

    // 3. Mandatory server-recorded freshness timestamp & non-expiration.
    if (typeof serverRec.verifiedAt !== 'number' || !Number.isFinite(serverRec.verifiedAt) || serverRec.verifiedAt <= 0) {
      refErrors.push('electrical_report_missing_verified_at');
    } else if (isEvidenceExpired(serverRec.verifiedAt, serverRec.expiresAt, params.now, params.maxAgeMs)) {
      refErrors.push('electrical_report_expired');
    }

    // 4. Server-recorded overall verdict & zero missingEvidence.
    const recMissing = Array.isArray(serverRec.missingEvidence) ? serverRec.missingEvidence.filter(Boolean) : [];
    if (recMissing.length > 0) {
      refErrors.push(...recMissing.map((m) => `electrical:${m}`));
    }
    if (serverRec.overallVerdict !== 'PASS') {
      refErrors.push(`electrical_verdict_${String(serverRec.overallVerdict || 'missing')}`);
    }

    // 5. Mandatory server-recorded verification report body (real Tier-1 or Tier-2 evaluation passing with zero missingEvidence).
    const srvReport = serverRec.report;
    let hasVerifiedBody = false;
    if (srvReport.overallVerdict !== 'PASS') {
      refErrors.push(`electrical_report_verdict_${String(srvReport.overallVerdict || 'missing')}`);
    }
    if (Array.isArray(srvReport.missingEvidence) && srvReport.missingEvidence.filter(Boolean).length > 0) {
      refErrors.push(...srvReport.missingEvidence.filter(Boolean).map((m) => `electrical:${m}`));
    }
    if (Array.isArray(srvReport.validationErrors) && srvReport.validationErrors.length > 0) {
      refErrors.push('electrical_report_validation_errors');
    }
    const t1 = validateTier1Reports(srvReport.tier1);
    const t2 = validateTier2Reports(srvReport.tier2Evaluation, srvReport.tier2Mna);
    if (t1.present) {
      if (t1.ok) hasVerifiedBody = true;
      else refErrors.push(...t1.missing);
    }
    if (t2.present) {
      if (t2.ok) hasVerifiedBody = true;
      else refErrors.push(...t2.missing);
    }
    if (!t1.present && !t2.present) {
      refErrors.push('electrical_report_missing_body');
    }

    if (refErrors.length > 0 || !hasVerifiedBody) {
      missing.push(...(refErrors.length > 0 ? refErrors : ['electrical_report_missing_body']));
      continue;
    }

    return {
      ok: true,
      missing: [],
      matchedVerdict: serverRec.overallVerdict,
      matchedReportId: serverRec.reportId,
    };
  }

  return { ok: false, missing: Array.from(new Set(missing.length > 0 ? missing : ['electrical_report_invalid'])) };
}

function evaluateLivePartsEvidence(params: {
  activeComps: CircuitYaml['components'];
  verifiedMap: Map<string, LcscVerifiedPartEvidence>;
  moduleContentHash: string;
  circuitYamlHash: string;
  now: number;
  maxAgeMs: number;
  projectDir?: string;
}): { ok: boolean; missing: string[]; verifiedLcscIds: string[] } {
  const missing: string[] = [];
  const verifiedLcscIds = new Set<string>();
  const expectedModHash = params.moduleContentHash.toLowerCase();
  const expectedYamlHash = params.circuitYamlHash.toLowerCase();
  const customManifest = params.projectDir ? readCustomLibraryManifestSync(params.projectDir) : null;

  for (const comp of params.activeComps) {
    const ref = comp.ref.trim();
    const rawLcsc = typeof comp.lcsc === 'string' ? comp.lcsc.trim() : '';
    const isIc = /^(U|IC)\d*/i.test(ref);

    // Native EasyEDA Pro schematic Short-Circuit Flag (`◇`, zero-BOM net-tie symbol): no LCSC/footprint required.
    if (
      comp.short_flag === true ||
      rawLcsc.toUpperCase() === 'SHORT_FLAG' ||
      (comp.eda_device_uuid ?? '').trim().toUpperCase() === 'SHORT_CIRCUIT_FLAG'
    ) {
      verifiedLcscIds.add(`short_flag:${ref}`);
      continue;
    }

    if (comp.library_status === 'needs_build') {
      missing.push(`custom_library_not_built:${ref}`);
      continue;
    }

    if (comp.library_status === 'custom_built') {
      const devUuid = (comp.eda_device_uuid ?? '').trim();
      const libUuid = (comp.library_uuid ?? '').trim();
      if (!devUuid || !libUuid) {
        missing.push(`custom_device_uuid_or_library_missing:${ref}`);
        continue;
      }
      if (customManifest) {
        const hit = customManifest.entries.find(
          (e) => e.device_uuid === devUuid && e.library_uuid === libUuid,
        );
        if (!hit) {
          missing.push(`custom_device_unverified_in_manifest:${ref}(${devUuid})`);
          continue;
        }
      }
      verifiedLcscIds.add(`custom:${devUuid}`);
      continue;
    }

    if (!rawLcsc || !/^C\d+$/i.test(rawLcsc)) {
      missing.push(`lcsc_missing_or_invalid:${ref}`);
      continue;
    }
    const lcsc = normalizeLcscId(rawLcsc);

    if (isIc && (!comp.eda_device_uuid || !comp.eda_device_uuid.trim())) {
      missing.push(`eda_device_uuid_missing:${ref}(${lcsc})`);
    }

    const ev = params.verifiedMap.get(lcsc);
    if (!ev || ev.verified !== true) {
      missing.push(`lcsc_live_unverified:${ref}(${lcsc})`);
      continue;
    }
    // V2-P0-01: Mandatory verifiedAt (cannot be omitted!)
    if (typeof ev.verifiedAt !== 'number' || !Number.isFinite(ev.verifiedAt) || ev.verifiedAt <= 0) {
      missing.push(`lcsc_missing_verified_at:${ref}(${lcsc})`);
      continue;
    }
    if (isEvidenceExpired(ev.verifiedAt, ev.expiresAt, params.now, params.maxAgeMs)) {
      missing.push(`lcsc_verification_expired:${ref}(${lcsc})`);
      continue;
    }
    // V2-P0-01: Mandatory real verification source (bare `{lcsc, verified:true}` is NEVER accepted!)
    const normSource = typeof ev.source === 'string' ? ev.source.trim().toLowerCase() : '';
    if (!normSource || !VALID_LCSC_VERIFICATION_SOURCES.has(normSource)) {
      missing.push(`lcsc_missing_or_invalid_source:${ref}(${lcsc})`);
      continue;
    }
    if (ev.in_stock === false || (typeof ev.stock === 'number' && (!Number.isFinite(ev.stock) || ev.stock <= 0))) {
      missing.push(`lcsc_out_of_stock:${ref}(${lcsc})`);
      continue;
    }

    // Content hash binding check (if supplied, must strictly match current module or circuit.yaml hash)
    const evHashA = typeof ev.contentHash === 'string' ? ev.contentHash.trim().toLowerCase() : '';
    const evHashB = typeof ev.moduleContentHash === 'string' ? ev.moduleContentHash.trim().toLowerCase() : '';
    if (evHashA && evHashB && evHashA !== evHashB) {
      missing.push(`lcsc_content_hash_mismatch:${ref}(${lcsc})`);
      continue;
    }
    const evBoundHash = evHashA || evHashB;
    if (evBoundHash && evBoundHash !== expectedModHash && evBoundHash !== expectedYamlHash) {
      missing.push(`lcsc_content_hash_mismatch:${ref}(${lcsc})`);
      continue;
    }

    const compUuid = (comp.eda_device_uuid ?? '').trim();
    const evUuid = (ev.eda_device_uuid ?? '').trim();
    const evMpn = (ev.mpn ?? '').trim();
    const compPart = (comp.part ?? '').trim();

    if (isIc) {
      if (!compUuid) {
        missing.push(`eda_device_uuid_missing:${ref}(${lcsc})`);
        continue;
      }
      if (!evUuid) {
        missing.push(`eda_device_uuid_unverified:${ref}(${lcsc})`);
        continue;
      }
      if (compUuid !== evUuid) {
        missing.push(`eda_device_uuid_mismatch:${ref}(${lcsc})`);
        continue;
      }
    } else {
      if (compUuid && evUuid && compUuid !== evUuid) {
        missing.push(`eda_device_uuid_mismatch:${ref}(${lcsc})`);
        continue;
      }
      // Require explicit part/content binding (contentHash, mpn, or eda_device_uuid)
      if (!evBoundHash && !evMpn && !evUuid) {
        missing.push(`lcsc_missing_part_or_content_binding:${ref}(${lcsc})`);
        continue;
      }
      if (
        compPart &&
        evMpn &&
        !evMpn.toLowerCase().includes(compPart.toLowerCase()) &&
        !compPart.toLowerCase().includes(evMpn.toLowerCase())
      ) {
        missing.push(`lcsc_mpn_mismatch:${ref}(${lcsc})`);
        continue;
      }
    }
    verifiedLcscIds.add(lcsc);
  }

  return {
    ok: missing.length === 0,
    missing: Array.from(new Set(missing)),
    verifiedLcscIds: Array.from(verifiedLcscIds),
  };
}

export async function harvestPassedSubcircuits(
  projectDir: string,
  scopedTaskId?: string | string[],
  options: HarvestPassedSubcircuitsOptions = {},
): Promise<HarvestPassedSubcircuitsResult> {
  const modulesRoot = path.join(projectDir, '.eda-agent', 'modules');
  const warnings: string[] = [];
  const topMissing: string[] = [];

  const explicitTaskIds: string[] = Array.isArray(scopedTaskId)
    ? scopedTaskId.map((s) => String(s ?? '').trim()).filter(Boolean)
    : typeof scopedTaskId === 'string' && scopedTaskId.trim()
      ? [scopedTaskId.trim()]
      : [];

  if (options.auditScope === 'page' && explicitTaskIds.length === 0) {
    warnings.push(
      '[harvest:scope] 页级审计缺少 task_id / task_ids 范围绑定，拒绝盲目遍历全工程子模块（请指定具体任务或使用 project 范围）',
    );
    return { harvested: [], warnings, missingEvidence: ['audit_task_scope'] };
  }

  if (!fsSync.existsSync(modulesRoot)) return { harvested: [], warnings, missingEvidence: topMissing };

  let taskDirs: string[] = [];
  if (explicitTaskIds.length > 0) {
    taskDirs = Array.from(new Set(explicitTaskIds));
  } else {
    try {
      const entries = await fs.readdir(modulesRoot, { withFileTypes: true });
      taskDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (err) {
      return {
        harvested: [],
        warnings: [`读取子模块目录失败: ${err instanceof Error ? err.message : String(err)}`],
        missingEvidence: ['modules_dir_unreadable'],
      };
    }
  }

  const subStore = getSubcircuitStore();
  const memSvc = getPartsMemoryService();
  const harvested: HarvestedModuleInfo[] = [];
  const now = Date.now();
  const maxAgeMs =
    typeof options.maxEvidenceAgeMs === 'number' && Number.isFinite(options.maxEvidenceAgeMs) && options.maxEvidenceAgeMs > 0
      ? options.maxEvidenceAgeMs
      : DEFAULT_EVIDENCE_TTL_MS;

  // P0-01: NEVER default `auditVerdict` to `'pass'`!
  const auditVerdict = options.auditVerdict;
  const electricalReports: ElectricalEvidenceRef[] = [
    ...(options.electricalReport ? [options.electricalReport] : []),
    ...(Array.isArray(options.electricalReports) ? options.electricalReports : []),
  ];
  const verifiedPartsMap = normalizeVerifiedPartsLookup(options.lcsc_verified_parts);

  // P1-14: Evaluate Dual-RAG gate if provided.
  const ragDecision: RagPackGateDecision | null =
    options.ragGateDecision ??
    (options.ragPack
      ? evaluateRagPackGate(options.ragPack, {
          humanConfirmed: options.ragHumanConfirmed,
          confirmedSnapshotVersion: options.ragConfirmedSnapshotVersion,
        })
      : null);

  for (const dirName of taskDirs) {
    const circuitPath = path.join(modulesRoot, dirName, 'circuit.yaml');
    if (!fsSync.existsSync(circuitPath)) continue;
    try {
      const yamlText = await fs.readFile(circuitPath, 'utf8');
      const circuitYamlHash = crypto.createHash('sha256').update(yamlText).digest('hex');
      const parsed = parseCircuitYaml(yamlText);
      const activeComps = parsed.components.filter((c) => !c.dnp);
      if (activeComps.length < 2) continue;

      const designPath = path.join(modulesRoot, dirName, 'design.md');
      let summary = parsed.module || dirName;
      if (fsSync.existsSync(designPath)) {
        const md = await fs.readFile(designPath, 'utf8');
        const firstLine = md
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length >= 10 && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('```'));
        if (firstLine) summary = `${parsed.module} — ${firstLine.slice(0, 160)}`;
      }

      const domain = inferSubcircuitDomain(parsed.module, parsed.ports);
      const { input_rails, output_rails, interfaces } = inferRailsAndInterfaces(parsed.ports);

      // Voyager gate: ALWAYS harvest as `candidate` first; promote ONLY via atomic `commitVerifiedModule(receipt)`.
      const saved = subStore.upsertModule({
        title: parsed.module || dirName,
        domain,
        summary,
        key_tradeoffs: (parsed.plan_changes ?? []).join('；').slice(0, 240),
        input_rails,
        output_rails,
        interfaces,
        blueprint: {
          ports: parsed.ports.map((p) => ({
            name: p.name,
            dir: p.dir === 'inout' ? 'bidir' : p.dir,
            ...(p.spec ? { spec: p.spec } : {}),
          })),
          components: parsed.components.map((c) => ({
            ref: c.ref,
            ...(c.part ? { part: c.part } : {}),
            ...(c.value ? { value: c.value } : {}),
            ...(c.lcsc ? { lcsc: c.lcsc } : {}),
            ...(c.eda_device_uuid ? { eda_device_uuid: c.eda_device_uuid } : {}),
            ...(c.pkg ? { pkg: c.pkg } : {}),
            ...(c.note ? { note: c.note } : {}),
            ...(c.dnp ? { dnp: true } : {}),
          })),
          nets: parsed.nets,
          design_notes: parsed.plan_changes ?? [],
        },
        trust_level: 'candidate',
        source_type: 'local',
      });

      const modMissing: string[] = [];
      if (auditVerdict !== 'pass') {
        modMissing.push('audit_verdict_pass');
      }

      const validation = validateCircuitDesign(parsed);
      const circuitValidatedActual = validation.errors.length === 0 && !validation.validatorError;
      if (validation.errors.length > 0) modMissing.push('circuit_validation_errors');
      if (validation.validatorError) modMissing.push('lesson_validator_unavailable');

      // Ports must exist in nets AND contain at least one concrete pin endpoint.
      const portsClosedActual = parsed.ports.every((p) => {
        const key = p.name.trim();
        const eps = parsed.nets[key];
        return Array.isArray(eps) && eps.length > 0;
      });
      if (!portsClosedActual) modMissing.push('ports_unclosed');

      const elecReportsForMod: ElectricalEvidenceRef[] = [...electricalReports];
      const savedElecPath = path.join(modulesRoot, dirName, 'electrical-reports.json');
      if (fsSync.existsSync(savedElecPath)) {
        try {
          const parsedSaved = JSON.parse(await fs.readFile(savedElecPath, 'utf8'));
          if (Array.isArray(parsedSaved)) {
            for (const item of parsedSaved) {
              if (item && typeof item === 'object' && typeof (item as { reportId?: unknown }).reportId === 'string') {
                elecReportsForMod.push(item as ElectricalEvidenceRef);
              }
            }
          }
        } catch {
          // ignore malformed optional receipts file
        }
      }

      const elecEval = evaluateElectricalEvidence({
        reports: elecReportsForMod,
        projectDir,
        taskId: dirName,
        moduleId: saved.module.module_id,
        moduleContentHash: saved.module.content_hash,
        circuitYamlHash,
        now,
        maxAgeMs,
      });
      if (!elecEval.ok) modMissing.push(...elecEval.missing);

      const partsEval = evaluateLivePartsEvidence({
        activeComps,
        verifiedMap: verifiedPartsMap,
        moduleContentHash: saved.module.content_hash,
        circuitYamlHash,
        now,
        maxAgeMs,
        projectDir,
      });
      if (!partsEval.ok) modMissing.push(...partsEval.missing);

      if (ragDecision && !ragDecision.allowed) {
        modMissing.push(`rag_human_confirm_required:${ragDecision.snapshotVersion}`);
      }

      const boardEvidenceHash =
        (typeof options.checks?.boardEvidenceContentHash === 'string'
          ? options.checks.boardEvidenceContentHash.trim()
          : '') ||
        (typeof options.boardEvidenceContentHash === 'string'
          ? options.boardEvidenceContentHash.trim()
          : '');
      if (options.targetTrust === 'board_proven') {
        if (!options.checks?.boardEvidence || !options.checks.boardEvidence.trim()) {
          modMissing.push('missing_board_evidence');
        }
        if (!boardEvidenceHash) {
          modMissing.push('missing_board_evidence_content_hash');
        } else if (boardEvidenceHash !== saved.module.content_hash) {
          modMissing.push('board_evidence_content_hash_mismatch');
        }
      }

      // Legacy boolean checks may ONLY tighten (force false), NEVER forge true without verifiable evidence!
      const yamlParsedOk = options.checks?.yamlParsed === false ? false : true;
      const circuitValidatedOk = options.checks?.circuitValidated === false ? false : circuitValidatedActual;
      const electricalVerifiedOk = options.checks?.electricalVerified === false ? false : elecEval.ok;
      const livePartsVerifiedOk = options.checks?.livePartsVerified === false ? false : partsEval.ok;
      const portsClosedOk = options.checks?.portsClosed === false ? false : portsClosedActual;
      if (!yamlParsedOk) modMissing.push('yaml_parse_check_failed');

      const dedupMissing = Array.from(new Set(modMissing));
      topMissing.push(...dedupMissing);

      const canPassReceipt =
        auditVerdict === 'pass' &&
        yamlParsedOk &&
        circuitValidatedOk &&
        electricalVerifiedOk &&
        livePartsVerifiedOk &&
        portsClosedOk &&
        (!ragDecision || ragDecision.allowed) &&
        dedupMissing.length === 0;

      const receipt: VerificationReceipt = {
        moduleId: saved.module.module_id,
        sourceContentHash: saved.module.content_hash,
        verifierVersion: options.verifierVersion ?? 'workflow-audit-v4',
        checks: {
          yamlParsed: yamlParsedOk,
          circuitValidated: circuitValidatedOk,
          electricalVerified: electricalVerifiedOk,
          livePartsVerified: livePartsVerifiedOk,
          portsClosed: portsClosedOk,
          ...(options.checks?.boardEvidence ? { boardEvidence: options.checks.boardEvidence } : {}),
          ...(boardEvidenceHash ? { boardEvidenceContentHash: boardEvidenceHash } : {}),
        },
        verdict: canPassReceipt ? 'pass' : 'fail',
        attempts: options.attempts ?? 1,
        createdAt: now,
        ...(options.targetTrust ? { targetTrust: options.targetTrust } : {}),
        ...(boardEvidenceHash ? { boardEvidenceContentHash: boardEvidenceHash } : {}),
        evidenceRefs: {
          projectDir: path.resolve(projectDir),
          taskId: dirName,
          ...(elecEval.matchedVerdict ? { electricalReportVerdict: elecEval.matchedVerdict } : {}),
          verifiedLcscIds: partsEval.verifiedLcscIds,
          ...(ragDecision ? { ragSnapshotVersion: ragDecision.snapshotVersion } : {}),
        },
      };

      const commitRes = subStore.commitVerifiedModule(receipt);
      if (!commitRes.ok) {
        const missText = dedupMissing.length > 0 ? `；缺证: ${dedupMissing.join(', ')}` : '';
        warnings.push(
          `[harvest:${dirName}] 模块 ${saved.module.module_id} 保留为 ${commitRes.trust_level ?? saved.module.trust_level}（未满足 VerificationReceipt 门禁: ${commitRes.reason}${missText}）`,
        );
      }

      memSvc.embedEntityInBackground({
        entityType: 'module',
        entityId: saved.module.module_id,
        partitionKey: saved.module.domain,
        contentHash: saved.module.content_hash,
        docText: [
          saved.module.title,
          saved.module.domain,
          saved.module.summary,
          saved.module.key_tradeoffs,
          saved.module.input_rails.join(' '),
          saved.module.output_rails.join(' '),
          saved.module.interfaces.join(' '),
          saved.module.core_lcsc_ids.join(' '),
        ]
          .filter(Boolean)
          .join(' | '),
      });

      harvested.push({
        module_id: saved.module.module_id,
        title: saved.module.title,
        created: saved.created,
        deduped: saved.dedupedByTopology,
        trust_level: commitRes.trust_level ?? saved.module.trust_level,
        receipt_verified: commitRes.ok,
        ...(dedupMissing.length > 0 ? { missingEvidence: dedupMissing } : {}),
      });
    } catch (err) {
      warnings.push(
        `[harvest:${dirName}] 解析或收割子模块失败: ${err instanceof Error ? err.message : String(err)}`,
      );
      topMissing.push(`parse_or_harvest_error:${dirName}`);
    }
  }

  return { harvested, warnings, missingEvidence: Array.from(new Set(topMissing)) };
}

let workflowResourceLeaseCount = 0;

/**
 * V2-P1-03: Reference-counted ownership lease for shared workflow SQLite stores
 * (`SubcircuitStore`, `LessonSkillStore`, `PartsMemoryService`).
 * Multi-instance daemons in the same Node process call `acquireWorkflowResources()` on startup
 * and invoke the returned `release()` on shutdown so shared DBs stay open until the last owner closes.
 */
export function acquireWorkflowResources(): () => void {
  workflowResourceLeaseCount += 1;
  const releaseSub = acquireSubcircuitStoreLease();
  const releaseLesson = acquireLessonSkillStoreLease();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    workflowResourceLeaseCount = Math.max(0, workflowResourceLeaseCount - 1);
    releaseSub();
    releaseLesson();
    if (workflowResourceLeaseCount === 0) {
      resetPartsMemoryService();
    }
  };
}

export function releaseWorkflowResources(): void {
  workflowResourceLeaseCount = Math.max(0, workflowResourceLeaseCount - 1);
  releaseSubcircuitStoreLease();
  releaseLessonSkillStoreLease();
  if (workflowResourceLeaseCount === 0) {
    resetPartsMemoryService();
  }
}

export function getWorkflowResourcesLeaseCount(): number {
  return workflowResourceLeaseCount;
}

/** Idempotent shutdown cleanup for workflow-managed SQLite stores (respects active multi-instance leases unless `force: true`). */
export function closeWorkflowResources(opts: { force?: boolean } = {}): void {
  if (!opts.force && workflowResourceLeaseCount > 0) {
    return;
  }
  if (opts.force) {
    workflowResourceLeaseCount = 0;
  }
  closeSubcircuitStore(opts);
  resetLessonSkillStore(opts);
  resetPartsMemoryService();
}
function resolveProjectNameForMemory(projectDir: string): string {
  try {
    const metaPath = path.join(projectDir, '.eda-project.json');
    const raw = JSON.parse(fsSync.readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
    if (typeof raw.name === 'string' && raw.name.trim()) return raw.name.trim();
  } catch {
    // fall through
  }
  try {
    const planText = fsSync.readFileSync(path.join(projectDir, '.eda-agent', 'plan.yaml'), 'utf8');
    const m = /^project:\s*(.+)$/m.exec(planText);
    if (m && m[1].trim()) return m[1].trim().replace(/^['"]|['"]$/g, '');
  } catch {
    // fall through
  }
  return path.basename(projectDir);
}

function sanitizeTaskId(taskId: string): string {
  const cleaned = taskId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid task_id: ${taskId}`);
  }
  return cleaned;
}

export interface CircuitValidationReport {
  errors: string[];
  warnings: string[];
  validatorError?: string;
  stats: {
    components: number;
    dnp_components: number;
    nets: number;
    ports: number;
  };
}

const VERBOSE_PASSIVE_VALUE_SPEC_RE =
  /(?:^|\s)(?:\d+(?:\.\d+)?\s*(?:m?V|kV)|±?\d+(?:\.\d+)?%|X[578][RSTU]|C0G|NP0|Y5V|±?\d+\s*ppm(?:\/[°℃]C)?|\d+(?:\.\d+)?\s*m?W)(?=$|\s|[,;/])/i;

function splitRefPrefixAndNumber(ref: string): { prefix: string; num: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const num = Number(m[2]);
  if (!Number.isFinite(num) || num <= 0) return null;
  return { prefix: m[1].toUpperCase(), num };
}

export async function collectWorkspaceExistingRefs(
  projectDir: string,
  excludeTaskId?: string,
): Promise<{
  ownerByRef: Map<string, string>;
  occupiedNumsByPrefix: Map<string, Set<number>>;
}> {
  const ownerByRef = new Map<string, string>();
  const occupiedNumsByPrefix = new Map<string, Set<number>>();
  const modsDir = path.join(projectDir, '.eda-agent', 'modules');
  let entries: string[];
  try {
    entries = await fs.readdir(modsDir);
  } catch {
    return { ownerByRef, occupiedNumsByPrefix };
  }
  const excludeNorm = excludeTaskId?.trim().toLowerCase();
  for (const name of entries) {
    if (excludeNorm && name.toLowerCase() === excludeNorm) continue;
    const circuitPath = path.join(modsDir, name, 'circuit.yaml');
    try {
      const raw = await fs.readFile(circuitPath, 'utf8');
      const parsed = parseCircuitYaml(raw);
      const taskLabel = parsed.task_id || name;
      if (excludeNorm && taskLabel.toLowerCase() === excludeNorm) continue;
      for (const comp of parsed.components) {
        const ref = comp.ref.trim();
        if (!ref) continue;
        const up = ref.toUpperCase();
        if (!ownerByRef.has(up)) ownerByRef.set(up, taskLabel);
        const split = splitRefPrefixAndNumber(ref);
        if (split) {
          let set = occupiedNumsByPrefix.get(split.prefix);
          if (!set) {
            set = new Set<number>();
            occupiedNumsByPrefix.set(split.prefix, set);
          }
          set.add(split.num);
        }
      }
    } catch {
      // Skip incomplete or malformed module directories
    }
  }
  return { ownerByRef, occupiedNumsByPrefix };
}

export function validateCircuitDesign(
  circuit: CircuitYaml,
  options?: {
    existingRefsByOtherModules?: Map<string, string>;
    occupiedNumsByPrefix?: Map<string, Set<number>>;
  },
): CircuitValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];

  const compByRef = new Map<string, CircuitYaml['components'][number]>();
  const duplicateRefs = new Set<string>();
  const otherRefOwners = options?.existingRefsByOtherModules;
  const occupiedByPrefix = new Map<string, Set<number>>();
  if (options?.occupiedNumsByPrefix) {
    for (const [k, v] of options.occupiedNumsByPrefix.entries()) {
      occupiedByPrefix.set(k, new Set(v));
    }
  }
  for (const comp of circuit.components) {
    const split = splitRefPrefixAndNumber(comp.ref);
    if (split) {
      let set = occupiedByPrefix.get(split.prefix);
      if (!set) {
        set = new Set<number>();
        occupiedByPrefix.set(split.prefix, set);
      }
      set.add(split.num);
    }
  }
  const suggestNextSequentialRef = (ref: string): string | null => {
    const split = splitRefPrefixAndNumber(ref);
    if (!split) return null;
    const set = occupiedByPrefix.get(split.prefix) ?? new Set<number>();
    let maxNum = 0;
    for (const n of set) {
      if (n > maxNum) maxNum = n;
    }
    let candidate = Math.max(1, maxNum + 1);
    while (set.has(candidate)) candidate += 1;
    set.add(candidate);
    occupiedByPrefix.set(split.prefix, set);
    return `${split.prefix}${candidate}`;
  };
  let dnpCount = 0;

  for (const comp of circuit.components) {
    const ref = comp.ref.trim();
    if (compByRef.has(ref)) {
      duplicateRefs.add(ref);
    } else {
      compByRef.set(ref, comp);
    }
    if (comp.dnp) dnpCount += 1;

    if (otherRefOwners) {
      const ownerTask = otherRefOwners.get(ref.toUpperCase());
      if (ownerTask) {
        const nextHint = suggestNextSequentialRef(ref);
        errors.push(
          `跨模块位号冲突: ${ref} 已被模块 "${ownerTask}" 占用${nextHint ? `，请顺延改用 ${nextHint}（同步更新 nets 中的 ${ref}.*）` : ''}（严禁跨页重号）`,
        );
      }
    }

    if (comp.value && /^(R|C|L|FB)\d+/i.test(ref) && VERBOSE_PASSIVE_VALUE_SPEC_RE.test(comp.value.trim())) {
      const shortVal = comp.value.trim().split(/[\s,;/]+/)[0] || comp.value.trim();
      warnings.push(
        `器件 ${ref} 的 value="${comp.value.trim()}" 夹带了耐压/精度/介质等冗余参数（易导致原理图丝印过宽叠字与 ATTRMATCHCODE 警告）；请将 value 精简为纯标称值（如 "${shortVal}"），其余规格写入 note。`,
      );
    }

    const isIc = /^(U|IC)\d*/i.test(ref);
    if (!comp.dnp && comp.library_status === 'needs_build') {
      const hasName = Boolean(comp.part?.trim() || comp.custom_device_spec?.mpn?.trim() || comp.value?.trim());
      if (!hasName) {
        errors.push(`待建库器件 ${ref} 缺少型号/名称（请在 part 或 custom_device_spec.mpn 中标明）`);
      }
      if (!comp.pins || Object.keys(comp.pins).length === 0) {
        warnings.push(`待建库器件 ${ref} 尚未声明 pins 引脚映射，建议补全以便 S2.5 建库专员核对`);
      }
      const spec = comp.custom_device_spec;
      if (!spec?.datasheet_path && !spec?.source_note && !comp.note) {
        warnings.push(`待建库器件 ${ref} 缺少 custom_device_spec.datasheet_path 或 source_note，S2.5 建库前需补齐手册/模块来源`);
      }
    } else if (!comp.dnp && comp.library_status === 'custom_built') {
      if (!comp.eda_device_uuid?.trim() || !comp.library_uuid?.trim()) {
        errors.push(`已建库器件 ${ref} (library_status=custom_built) 必须同时包含 eda_device_uuid 与 library_uuid`);
      }
    } else if (!comp.dnp && isIc && (!comp.lcsc || !comp.eda_device_uuid)) {
      const missing: string[] = [];
      if (!comp.lcsc) missing.push('lcsc');
      if (!comp.eda_device_uuid) missing.push('eda_device_uuid');
      warnings.push(`核心器件 ${ref} (${comp.part ?? comp.value ?? ''}) 缺少 ${missing.join(' / ')}`);
    } else if (!comp.dnp && !comp.lcsc) {
      warnings.push(`器件 ${ref} 缺少立创 lcsc 编号`);
    }
  }

  for (const ref of duplicateRefs) {
    errors.push(`器件位号重复: ${ref}`);
  }

  const portNames = new Set(circuit.ports.map((p) => p.name.trim()));
  const pinToNet = new Map<string, string>();
  const netNames = Object.keys(circuit.nets);

  for (const [netName, endpoints] of Object.entries(circuit.nets)) {
    const uniqueEndpoints = new Set<string>();
    for (const rawEp of endpoints) {
      const ep = String(rawEp ?? '').trim();
      const dotIdx = ep.indexOf('.');
      if (dotIdx <= 0 || dotIdx === ep.length - 1) {
        errors.push(`网络 ${netName} 包含非法引脚格式 "${ep}"（应为 位号.引脚号，例如 U1.1）`);
        continue;
      }
      const ref = ep.slice(0, dotIdx);
      const pin = ep.slice(dotIdx + 1);
      const comp = compByRef.get(ref);
      if (!comp) {
        errors.push(`网络 ${netName} 引用了未在 components 中定义的位号 "${ref}" (${ep})`);
        continue;
      }
      if (comp.pins && Object.keys(comp.pins).length > 0 && !(pin in comp.pins)) {
        errors.push(
          `网络 ${netName} 引用了 ${ref} 的未声明引脚 "${pin}"（${ref}.pins 仅定义了: ${Object.keys(comp.pins).join(', ')}）`,
        );
      }

      const prevNet = pinToNet.get(ep);
      if (prevNet && prevNet !== netName) {
        errors.push(`引脚冲突: ${ep} 同时出现在网络 "${prevNet}" 与 "${netName}"`);
      } else {
        pinToNet.set(ep, netName);
      }
      uniqueEndpoints.add(ep);
    }

    const isPowerOrPort =
      portNames.has(netName) || /^(gnd|agnd|dgnd|pgnd|nc)$/i.test(netName.trim());
    if (uniqueEndpoints.size === 1 && !isPowerOrPort) {
      warnings.push(
        `网络 ${netName} 在本模块仅有 1 个引脚 (${Array.from(uniqueEndpoints)[0]}) 且未声明为对外 port，请确认是否遗漏连接或应加入 ports`,
      );
    }
  }

  const PASSTHROUGH_PORT_SPEC_RE =
    /(?:过路|透传|直通|不消耗|不接入|未在本页|仅供(?:其他|下游|其它|T\d+)|pass[\s-]?through|feed[\s-]?through|unused\s+on\s+this\s+page)/i;
  const POWER_PORT_NAME_RE =
    /^(?:VBUS|VIN|VOUT|VCC|VDD|VSS|GND|AGND|DGND|PGND|VBAT|VSYS|AVDD|DVDD|\+?\d+(?:V\d*|\.\d+V)|(?:3V3|5V|12V|24V|1V8|2V5)(?:_[A-Z0-9]+)?)$/i;
  const missingSignalPorts: string[] = [];
  for (const port of circuit.ports) {
    if (!Object.prototype.hasOwnProperty.call(circuit.nets, port.name)) {
      const specText = String(port.spec ?? '').trim();
      const isPassthrough =
        PASSTHROUGH_PORT_SPEC_RE.test(specText) ||
        (port.dir === 'power' &&
          (POWER_PORT_NAME_RE.test(port.name.trim()) ||
            !specText ||
            /power|电源|供电|地/i.test(specText)));
      if (isPassthrough) {
        warnings.push(
          `过路/电源端口 ports.${port.name} 未出现在 nets 连接表中（若本页确实不接入任何器件引脚则属预期）`,
        );
      } else {
        missingSignalPorts.push(port.name);
      }
    }
  }
  if (missingSignalPorts.length > 0) {
    const preview = missingSignalPorts.slice(0, 12).join(', ');
    const extra = missingSignalPorts.length > 12 ? ` 等共 ${missingSignalPorts.length} 个` : '';
    errors.push(
      `对外信号端口未落网: ${preview}${extra} 已声明在 ports 中但未出现在 nets 连接表（会导致脚本阶段漏放 NetPort 造成跨页悬空）。请将每个本页实际连接的信号端口落到具体器件引脚（如 CAN_TX: ["U1.5"]）；若确属本页不接入器件的纯过路电源轨，请将 dir 设为 "power" 或在 spec 中注明“过路/本页不消耗”。`,
    );
  }

  // 挂载点 ③：经验 Skill 硬锚点校验（料号 + 网名词边界组合；caution 进警告，已核验 blocker 拦截提交除非显式 waiver）
  let validatorError: string | undefined;
  try {
    const rawCircuit = circuit as unknown as { waivers?: Record<string, string> };
    const lessonHits = getLessonSkillStore().matchCircuitDesign({
      components: circuit.components
        .filter((c) => !c.dnp)
        .map((c) => ({ ref: c.ref, part: c.part ?? c.value, lcsc: c.lcsc })),
      nets: circuit.nets,
      waivers: rawCircuit.waivers,
    });
    for (const hit of lessonHits) {
      const msg = `[经验拦截 ${hit.lesson_id}] 命中 ${hit.matched_by}：${hit.pitfall} 建议：${hit.remedy}`;
      if (hit.effective_severity === 'blocker') {
        errors.push(`${msg}（若确认当前场景适用，可在 circuit.yaml 添加 waivers.${hit.lesson_id} 说明豁免理由）`);
      } else {
        warnings.push(hit.waived ? `${msg}（已豁免: ${hit.waiver_reason}）` : msg);
      }
    }
  } catch (err) {
    // 经验库异常不阻断草稿保存，但显式记录 validatorError 阻止自动签发 verified 回执
    validatorError = err instanceof Error ? err.message : String(err);
    warnings.push(`[经验校验器异常] 无法完成经验硬锚点校验（收割将保持 candidate）: ${validatorError}`);
  }

  return {
    errors,
    warnings,
    ...(validatorError ? { validatorError } : {}),
    stats: {
      components: circuit.components.length,
      dnp_components: dnpCount,
      nets: netNames.length,
      ports: circuit.ports.length,
    },
  };
}

export async function readPlanFiles(projectDir: string): Promise<{
  ok: boolean;
  plan: PlanYaml | null;
  plan_yaml: string | null;
  plan_md: string | null;
}> {
  const agentDir = path.join(projectDir, '.eda-agent');
  const yamlPath = path.join(agentDir, 'plan.yaml');
  const mdPath = path.join(agentDir, 'plan.md');

  let planYaml: string | null = null;
  let planMd: string | null = null;
  let plan: PlanYaml | null = null;

  try {
    planYaml = await fs.readFile(yamlPath, 'utf8');
    plan = parsePlanYaml(planYaml);
  } catch {
    plan = null;
  }

  try {
    planMd = await fs.readFile(mdPath, 'utf8');
  } catch {
    planMd = null;
  }

  return { ok: true, plan, plan_yaml: planYaml, plan_md: planMd };
}

function formatYamlValidationError(err: unknown): string {
  if (err && typeof err === 'object' && 'issues' in err && Array.isArray((err as { issues?: unknown[] }).issues)) {
    const issues = (err as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues;
    return issues
      .slice(0, 6)
      .map((iss) => {
        const p = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '(root)';
        return `${p}: ${iss.message ?? 'invalid value'}`;
      })
      .join('；');
  }
  return err instanceof Error ? err.message : String(err);
}

export async function savePlanFiles(
  projectDir: string,
  input: { plan_yaml: string; plan_md?: string },
): Promise<{
  ok: boolean;
  plan?: PlanYaml;
  plan_yaml_path?: string;
  plan_md_path?: string;
  error?: string;
}> {
  let parsed: PlanYaml;
  try {
    parsed = parsePlanYaml(input.plan_yaml);
  } catch (err) {
    return {
      ok: false,
      error: `plan.yaml 校验失败: ${formatYamlValidationError(err)}`,
    };
  }

  const agentDir = path.join(projectDir, '.eda-agent');
  await fs.mkdir(agentDir, { recursive: true });
  const yamlPath = path.join(agentDir, 'plan.yaml');
  const mdPath = path.join(agentDir, 'plan.md');

  await fs.writeFile(yamlPath, stringifyPlanYaml(parsed), 'utf8');

  if (typeof input.plan_md === 'string' && input.plan_md.trim()) {
    await fs.writeFile(mdPath, input.plan_md.trim() + '\n', 'utf8');
  }

  return {
    ok: true,
    plan: parsed,
    plan_yaml_path: yamlPath.replace(/\\/g, '/'),
    ...(input.plan_md ? { plan_md_path: mdPath.replace(/\\/g, '/') } : {}),
  };
}

export type ArtifactWriteMode = 'replace' | 'append';

async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

function mergeYamlContent(existing: string, chunk: string, mode: ArtifactWriteMode): string {
  const cleaned = chunk.replace(/^(\r?\n)+/, '').replace(/\s+$/, '');
  if (!cleaned) return existing;
  if (mode === 'replace' || !existing.trim()) {
    return cleaned + '\n';
  }
  const prefix = existing.endsWith('\n') ? existing : existing + '\n';
  return prefix + cleaned + '\n';
}

function mergeMarkdownContent(existing: string, chunk: string, mode: ArtifactWriteMode): string {
  const cleaned = chunk.replace(/^(\r?\n)+/, '').replace(/\s+$/, '');
  if (!cleaned) return existing;
  if (mode === 'replace' || !existing.trim()) {
    return cleaned + '\n';
  }
  const prefix = existing.endsWith('\n') ? existing : existing + '\n';
  const sep = prefix.endsWith('\n\n') ? '' : '\n';
  return prefix + sep + cleaned + '\n';
}

function buildDefaultAuditRagPack(budget?: Partial<RagPackBudget>): RagPack {
  const candidates: RagCandidate[] = [];
  try {
    const lessons = getLessonSkillStore().listLessons(false);
    for (const l of lessons) {
      const stages = Array.isArray(l.stages) ? l.stages : [];
      if (!stages.includes('audit')) continue;
      const isBlocker = l.severity === 'blocker' && (l.trust_level === 'verified' || l.trust_level === 'board_proven');
      candidates.push({
        id: l.lesson_id,
        source: 'lesson',
        stage: 'audit',
        score: isBlocker ? 1.0 : 0.7,
        hard: isBlocker,
        trustLevel: l.trust_level,
        severity: l.severity,
        text: `${l.title}: ${l.pitfall} -> ${l.remedy}`.slice(0, 260),
      });
    }
  } catch {
    // ignore: lesson store unavailable will be handled by validatorError
  }
  return packDualRag(candidates, {
    maxItems: 8,
    maxChars: 6000,
    headSlots: 3,
    tailSlots: 3,
    ...budget,
  });
}

export async function submitModuleArtifact(
  projectDir: string,
  input: {
    task_id?: string;
    task_ids?: string[];
    role: AgentRole;
    circuit_yaml?: string;
    design_md?: string;
    report_md?: string;
    audit_scope?: 'page' | 'project';
    target_page?: string;
    verdict?: 'pass' | 'pass_with_warnings' | 'fail';
    summary?: string;
    script_status?: 'completed' | 'blocked';
    blocker_kind?: string;
    suggested_fix?: string;
    write_mode?: ArtifactWriteMode;
    finalize?: boolean;
    verification_checks?: Partial<VerificationReceiptChecks>;
    electrical_report?: ElectricalEvidenceRef;
    electrical_reports?: ElectricalEvidenceRef[];
    lcsc_verified_parts?: LcscVerifiedPartEvidence[] | Record<string, LcscVerifiedPartEvidence>;
    audit_rag_pack?: RagPack;
    audit_rag_candidates?: RagCandidate[];
    audit_rag_budget?: Partial<RagPackBudget>;
    rag_human_confirmed?: boolean;
    rag_confirmed_snapshot_version?: string;
  },
): Promise<{
  ok: boolean;
  finalized?: boolean;
  blocked?: boolean;
  task_id: string;
  status?: string;
  verdict?: 'pass' | 'pass_with_warnings' | 'fail';
  updated_files?: string[];
  file_sizes?: Record<string, number>;
  circuit_yaml_path?: string;
  design_md_path?: string;
  report_md_path?: string;
  archive_path?: string;
  stats?: CircuitValidationReport['stats'];
  warnings?: string[];
  staging_warnings?: string[];
  harvest_warnings?: string[];
  missing_evidence?: string[];
  needs_human_confirm?: boolean;
  rag_pack?: {
    snapshotVersion: string;
    packedIds: string[];
    droppedIds: string[];
    needsHumanConfirm: boolean;
    gateAllowed: boolean;
    gateReason?: string;
    packPath?: string;
  };
  validation_errors?: string[];
  memory_ingested?: { count: number; lcsc_ids: string[] };
  memory_promoted?: string[];
  modules_harvested?: HarvestedModuleInfo[];
  note?: string;
  error?: string;
}> {
  const writeMode: ArtifactWriteMode = input.write_mode === 'append' ? 'append' : 'replace';
  const finalize = input.finalize !== false;
  const summaryText = (input.summary ?? '').trim();

  if (input.role === 'audit') {
    const scope = input.audit_scope === 'project' ? 'project' : 'page';
    const rawPage = (input.target_page || '').trim();
    const verdict =
      input.verdict === 'pass' || input.verdict === 'fail' || input.verdict === 'pass_with_warnings'
        ? input.verdict
        : 'pass_with_warnings';
    const explicitTaskIds = Array.from(
      new Set(
        [
          ...(typeof input.task_id === 'string' && input.task_id.trim() ? [input.task_id.trim()] : []),
          ...(Array.isArray(input.task_ids) ? input.task_ids.map((s) => String(s ?? '').trim()).filter(Boolean) : []),
        ],
      ),
    );
    const label =
      explicitTaskIds[0] ||
      (scope === 'project' ? 'project-audit' : `page-audit-${rawPage || 'current'}`);
    const safeSlug = label
      .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'audit';

    const agentDir = path.join(projectDir, '.eda-agent');
    const auditsDir = path.join(agentDir, 'audits');
    await fs.mkdir(auditsDir, { recursive: true });

    const reportPath = path.join(agentDir, 'audit-report.md');
    const incomingChunk = input.report_md ?? input.design_md;
    const hasIncoming = Boolean(incomingChunk && incomingChunk.trim());

    if (!finalize) {
      if (!hasIncoming) {
        return {
          ok: false,
          finalized: false,
          task_id: label,
          error: '分步暂存审计报告（finalize=false）时必须提供 report_md 内容',
        };
      }
      const existing = writeMode === 'append' ? await readTextIfExists(reportPath) : '';
      const merged = mergeMarkdownContent(existing, incomingChunk!, writeMode);
      await fs.writeFile(reportPath, merged, 'utf8');
      return {
        ok: true,
        finalized: false,
        task_id: label,
        updated_files: ['audit-report.md'],
        file_sizes: { report_md_chars: merged.length },
        report_md_path: reportPath.replace(/\\/g, '/'),
        note: `审计报告已按 ${writeMode} 暂存（共 ${merged.length} 字符，尚未归档与回调主会话）。写完后请调用 submit_artifact(..., finalize=true) 正式提交。`,
      };
    }

    const existing = await readTextIfExists(reportPath);
    const bodyMd = hasIncoming
      ? mergeMarkdownContent(existing, incomingChunk!, writeMode).trim()
      : existing.trim();

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const archivePath = path.join(auditsDir, `${safeSlug}_${stamp}.md`);

    // P1-14: Build/bind & persist U-shape Dual-RAG audit evidence pack snapshot.
    const auditRagPack: RagPack =
      input.audit_rag_pack ??
      (Array.isArray(input.audit_rag_candidates)
        ? packDualRag(
            input.audit_rag_candidates.filter((c) => c.stage === 'audit'),
            { maxItems: 8, maxChars: 6000, headSlots: 3, tailSlots: 3, ...input.audit_rag_budget },
          )
        : buildDefaultAuditRagPack(input.audit_rag_budget));
    const ragGate = evaluateRagPackGate(auditRagPack, {
      humanConfirmed: input.rag_human_confirmed,
      confirmedSnapshotVersion: input.rag_confirmed_snapshot_version,
    });
    const ragPackPath = path.join(auditsDir, `${safeSlug}_${stamp}.rag-pack.json`);
    await fs.writeFile(
      ragPackPath,
      JSON.stringify(
        {
          snapshotVersion: ragGate.snapshotVersion,
          scope,
          taskIds: explicitTaskIds,
          packedIds: ragGate.packedIds,
          droppedIds: ragGate.droppedIds,
          dropped: auditRagPack.dropped,
          conflicts: auditRagPack.conflicts,
          needsHumanConfirm: !ragGate.allowed || auditRagPack.needsHumanConfirm,
          gateAllowed: ragGate.allowed,
          gateReason: ragGate.reason,
          totalChars: auditRagPack.totalChars,
          createdAt: Date.now(),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const header = [
      `# 原理图审计报告 (${scope === 'project' ? '全工程' : `图页 ${rawPage || '当前页'}`})`,
      '',
      `- **审计结论**: \`${verdict}\``,
      `- **审计时间**: ${new Date().toISOString()}`,
      `- **证据包快照**: \`${ragGate.snapshotVersion}\` (gate=${ragGate.allowed ? 'ready' : 'needs_human_confirm'})`,
      `- **摘要**: ${summaryText || '已完成审计'}`,
      '',
    ].join('\n');

    const fullContent = bodyMd
      ? (bodyMd.startsWith('#') ? bodyMd : `${header}\n${bodyMd}`) + '\n'
      : `${header}\n`;

    await fs.writeFile(reportPath, fullContent, 'utf8');
    await fs.writeFile(archivePath, fullContent, 'utf8');

    // Resolve bound task scope for page audit vs project audit (P0-01).
    let resolvedScopedTasks: string[] | undefined;
    const harvestWarningsList: string[] = [];
    const missingEvidenceList: string[] = [];

    if (scope === 'page') {
      if (explicitTaskIds.length > 0) {
        resolvedScopedTasks = explicitTaskIds;
      } else {
        // Page audit without explicit task_id/task_ids MUST NOT blindly traverse the whole project.
        harvestWarningsList.push(
          `[audit:page] 页审计 (${rawPage || 'current'}) 未绑定 task_id / task_ids，拒绝全工程盲目晋级与收割`,
        );
        missingEvidenceList.push('audit_task_scope');
      }
    } else if (explicitTaskIds.length > 0) {
      resolvedScopedTasks = explicitTaskIds;
    }

    if (!ragGate.allowed) {
      harvestWarningsList.push(
        `[audit:rag-gate] Dual-RAG 证据包 ${ragGate.snapshotVersion} 存在溢出硬锚或冲突（${ragGate.reason}），暂停自动签发 verified，等待同版人工确认`,
      );
      missingEvidenceList.push(`rag_human_confirm_required:${ragGate.snapshotVersion}`);
    }

    let memoryPromoted: string[] | undefined;
    let modulesHarvested: HarvestedModuleInfo[] | undefined;
    const canPromoteParts =
      (verdict === 'pass' || verdict === 'pass_with_warnings') &&
      ragGate.allowed &&
      (scope === 'project' || (resolvedScopedTasks !== undefined && resolvedScopedTasks.length > 0));
    if (canPromoteParts) {
      try {
        clearToolsConfigCache();
        const memoryCfg = readToolsConfig().memory;
        if (memoryCfg.enabled) {
          if (resolvedScopedTasks && resolvedScopedTasks.length > 0) {
            const promotedSet = new Set<string>();
            for (const tid of resolvedScopedTasks) {
              const promoted = getPartsMemoryService().promoteProjectPartsToVerified(projectDir, tid);
              for (const id of promoted.promoted) promotedSet.add(id);
            }
            memoryPromoted = Array.from(promotedSet);
          } else if (scope === 'project') {
            const promoted = getPartsMemoryService().promoteProjectPartsToVerified(projectDir, undefined);
            memoryPromoted = promoted.promoted;
          }
        }
      } catch {
        // ignore: memory archive is best-effort
      }
    }

    if (verdict === 'pass' && (scope === 'project' || (resolvedScopedTasks && resolvedScopedTasks.length > 0))) {
      try {
        const { harvested, warnings, missingEvidence } = await harvestPassedSubcircuits(
          projectDir,
          resolvedScopedTasks,
          {
            auditVerdict: verdict,
            auditScope: scope,
            ...(input.verification_checks ? { checks: input.verification_checks } : {}),
            ...(input.electrical_report ? { electricalReport: input.electrical_report } : {}),
            ...(input.electrical_reports ? { electricalReports: input.electrical_reports } : {}),
            ...(input.lcsc_verified_parts ? { lcsc_verified_parts: input.lcsc_verified_parts } : {}),
            ragPack: auditRagPack,
            ragGateDecision: ragGate,
            ragHumanConfirmed: input.rag_human_confirmed,
            ragConfirmedSnapshotVersion: input.rag_confirmed_snapshot_version,
          },
        );
        if (harvested.length > 0) modulesHarvested = harvested;
        if (warnings.length > 0) harvestWarningsList.push(...warnings);
        if (missingEvidence.length > 0) missingEvidenceList.push(...missingEvidence);
      } catch (err) {
        harvestWarningsList.push(
          `子模块收割异常: ${err instanceof Error ? err.message : String(err)}`,
        );
        missingEvidenceList.push('harvest_exception');
      }
    }

    const dedupMissing = Array.from(new Set(missingEvidenceList));
    return {
      ok: true,
      finalized: true,
      task_id: label,
      status: verdict,
      verdict,
      report_md_path: reportPath.replace(/\\/g, '/'),
      archive_path: archivePath.replace(/\\/g, '/'),
      file_sizes: { report_md_chars: fullContent.length },
      ...(memoryPromoted ? { memory_promoted: memoryPromoted } : {}),
      ...(modulesHarvested ? { modules_harvested: modulesHarvested } : {}),
      ...(harvestWarningsList.length > 0 ? { harvest_warnings: harvestWarningsList } : {}),
      ...(dedupMissing.length > 0 ? { missing_evidence: dedupMissing } : {}),
      ...(!ragGate.allowed ? { needs_human_confirm: true } : {}),
      rag_pack: {
        snapshotVersion: ragGate.snapshotVersion,
        packedIds: ragGate.packedIds,
        droppedIds: ragGate.droppedIds,
        needsHumanConfirm: !ragGate.allowed || auditRagPack.needsHumanConfirm,
        gateAllowed: ragGate.allowed,
        ...(ragGate.reason ? { gateReason: ragGate.reason } : {}),
        packPath: ragPackPath.replace(/\\/g, '/'),
      },
      note: '审计报告已落盘至 .eda-agent/audit-report.md 并归档。',
    };
  }

  let safeId: string;
  try {
    safeId = sanitizeTaskId(input.task_id || '');
  } catch (err) {
    return {
      ok: false,
      finalized: false,
      task_id: input.task_id || '',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const modDir = path.join(projectDir, '.eda-agent', 'modules', safeId);
  await fs.mkdir(modDir, { recursive: true });
  const circuitPath = path.join(modDir, 'circuit.yaml');
  const designPath = path.join(modDir, 'design.md');

  if (input.role === 'selection') {
    const hasCircuit = Boolean(input.circuit_yaml && input.circuit_yaml.trim());
    const hasDesign = Boolean(input.design_md && input.design_md.trim());

    if (!finalize) {
      if (!hasCircuit && !hasDesign) {
        // A retry or an agent-side checkpoint may arrive after the chunk was
        // already written by an earlier call (or by the file tool). Treat that
        // case as an idempotent no-op instead of turning a successful staged
        // artifact into a 400 response. An empty module still fails below so
        // a dropped first chunk cannot be mistaken for a persisted artifact.
        const stagedYaml = await readTextIfExists(circuitPath);
        const stagedMd = await readTextIfExists(designPath);
        const stagedFiles: string[] = [];
        const stagedSizes: Record<string, number> = {};
        if (stagedYaml.trim()) {
          stagedFiles.push('circuit.yaml');
          stagedSizes.circuit_yaml_chars = stagedYaml.length;
        }
        if (stagedMd.trim()) {
          stagedFiles.push('design.md');
          stagedSizes.design_md_chars = stagedMd.length;
        }
        if (stagedFiles.length > 0) {
          return {
            ok: true,
            finalized: false,
            task_id: safeId,
            updated_files: [],
            file_sizes: stagedSizes,
            ...(stagedYaml.trim() ? { circuit_yaml_path: circuitPath.replace(/\\/g, '/') } : {}),
            ...(stagedMd.trim() ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
            note: `未提供新的分片，保留已有暂存文件 ${stagedFiles.join(' / ')}（尚未做最终校验与状态流转）。写完所有内容后请调用 submit_artifact(task_id="${safeId}", summary="...", finalize=true) 完成校验与正式交付。`,
          };
        }
        return {
          ok: false,
          finalized: false,
          task_id: safeId,
          error:
            '分步暂存（finalize=false）时本次请求和磁盘上都没有 circuit_yaml/design_md；首次暂存必须提供至少一项内容，已有暂存文件时才可省略本次分片',
        };
      }
      const updatedFiles: string[] = [];
      const fileSizes: Record<string, number> = {};
      const stagingWarnings: string[] = [];
      if (hasCircuit) {
        const existingYaml = writeMode === 'append' ? await readTextIfExists(circuitPath) : '';
        const mergedYaml = mergeYamlContent(existingYaml, input.circuit_yaml!, writeMode);
        let stagedYamlToWrite = mergedYaml;

        // Non-blocking schema & cross-module precheck on staging; when the staged YAML is a complete
        // circuit (components + nets present) and parses cleanly, canonicalize immediately so
        // `eda_sch_electrical_verify` hashes the EXACT same bytes that `finalize=true` will persist
        // (eliminating electrical_report_content_hash_mismatch at S4!). Keep incomplete mid-stream
        // chunks verbatim so subsequent `write_mode="append"` calls still append under `components:`.
        try {
          const parsedDraft = parseCircuitYaml(mergedYaml);
          const hasCompleteSections =
            parsedDraft.components.length > 0 && Object.keys(parsedDraft.nets ?? {}).length > 0;
          if (hasCompleteSections) {
            stagedYamlToWrite = stringifyCircuitYaml(parsedDraft);
          }
          if (writeMode === 'replace') {
            const wsRefs = await collectWorkspaceExistingRefs(projectDir, safeId);
            const draftReport = validateCircuitDesign(parsedDraft, {
              existingRefsByOtherModules: wsRefs.ownerByRef,
              occupiedNumsByPrefix: wsRefs.occupiedNumsByPrefix,
            });
            for (const errMsg of draftReport.errors) {
              stagingWarnings.push(`[预检错误] ${errMsg}`);
            }
            for (const warnMsg of draftReport.warnings) {
              stagingWarnings.push(`[预检告警] ${warnMsg}`);
            }
          }
        } catch (err) {
          if (writeMode === 'replace') {
            stagingWarnings.push(`[schema预检] ${formatYamlValidationError(err)}`);
          }
        }
        await fs.writeFile(circuitPath, stagedYamlToWrite, 'utf8');
        updatedFiles.push('circuit.yaml');
        fileSizes.circuit_yaml_chars = stagedYamlToWrite.length;
      }
      if (hasDesign) {
        const existingMd = writeMode === 'append' ? await readTextIfExists(designPath) : '';
        const mergedMd = mergeMarkdownContent(existingMd, input.design_md!, writeMode);
        await fs.writeFile(designPath, mergedMd, 'utf8');
        updatedFiles.push('design.md');
        fileSizes.design_md_chars = mergedMd.length;
      }
      const stagingHint =
        stagingWarnings.length > 0
          ? ` 暂存预检发现 ${stagingWarnings.length} 项问题（见 staging_warnings），建议先修正再跑 eda_sch_electrical_verify，避免终签失败重算哈希。`
          : '';
      return {
        ok: true,
        finalized: false,
        task_id: safeId,
        updated_files: updatedFiles,
        file_sizes: fileSizes,
        ...(hasCircuit ? { circuit_yaml_path: circuitPath.replace(/\\/g, '/') } : {}),
        ...(hasDesign ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
        ...(stagingWarnings.length > 0 ? { staging_warnings: stagingWarnings } : {}),
        note: `已按 ${writeMode} 暂存 ${updatedFiles.join(' / ')}（尚未做最终校验与状态流转）。${stagingHint}写完所有内容后请调用 submit_artifact(task_id="${safeId}", summary="...", finalize=true) 完成校验与正式交付。`,
      };
    }

    const existingYaml = await readTextIfExists(circuitPath);
    const candidateYaml = hasCircuit
      ? mergeYamlContent(existingYaml, input.circuit_yaml!, writeMode)
      : existingYaml;

    if (!candidateYaml.trim()) {
      return {
        ok: false,
        finalized: false,
        task_id: safeId,
        error: '选型角色正式提交产物必须包含 circuit_yaml（可直接传入，或先用 finalize=false 分步写入）',
      };
    }

    let parsedCircuit: CircuitYaml;
    try {
      parsedCircuit = parseCircuitYaml(candidateYaml);
    } catch (err) {
      return {
        ok: false,
        finalized: false,
        task_id: safeId,
        error: `circuit.yaml 校验失败: ${formatYamlValidationError(err)}`,
      };
    }

    const wsRefs = await collectWorkspaceExistingRefs(projectDir, safeId);
    const report = validateCircuitDesign(parsedCircuit, {
      existingRefsByOtherModules: wsRefs.ownerByRef,
      occupiedNumsByPrefix: wsRefs.occupiedNumsByPrefix,
    });
    if (report.errors.length > 0) {
      return {
        ok: false,
        finalized: false,
        task_id: safeId,
        stats: report.stats,
        validation_errors: report.errors,
        ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
        error: `circuit.yaml 电气自检未通过（${report.errors.length} 项硬错误），请修正后重新提交`,
      };
    }

    const normalizedYaml = stringifyCircuitYaml(parsedCircuit);
    if (hasCircuit || existingYaml !== normalizedYaml) {
      await fs.writeFile(circuitPath, normalizedYaml, 'utf8');
    }

    // Persist S2 electrical verification receipt references so downstream S4 audit can auto-verify
    // and promote passing subcircuits without requiring manual reportId re-entry.
    const submittedElecReports: ElectricalEvidenceRef[] = [
      ...(input.electrical_report ? [input.electrical_report] : []),
      ...(Array.isArray(input.electrical_reports) ? input.electrical_reports : []),
    ].filter((r) => Boolean(r && typeof r.reportId === 'string' && r.reportId.trim()));
    if (submittedElecReports.length > 0) {
      try {
        await fs.writeFile(
          path.join(modDir, 'electrical-reports.json'),
          JSON.stringify(submittedElecReports, null, 2),
          'utf8',
        );
      } catch {
        // non-fatal
      }
    }

    const existingMd = await readTextIfExists(designPath);
    let finalMd: string;
    if (hasDesign) {
      finalMd = mergeMarkdownContent(existingMd, input.design_md!, writeMode);
      await fs.writeFile(designPath, finalMd, 'utf8');
    } else if (existingMd.trim()) {
      finalMd = existingMd;
    } else {
      finalMd = `# ${parsedCircuit.module} (${safeId}) 选型设计说明\n\n${summaryText || '已完成器件选型。'}\n`;
      await fs.writeFile(designPath, finalMd, 'utf8');
    }

    await updateTaskStatusIfPresent(projectDir, safeId, 'selection_review');

    // Auto-ingest the finalized selection artifact into the parts memory archive.
    // Memory failures must NEVER break the selection delivery itself.
    let memoryIngested: { count: number; lcsc_ids: string[] } | undefined;
    try {
      clearToolsConfigCache();
      const memoryCfg = readToolsConfig().memory;
      if (memoryCfg.enabled && memoryCfg.autoIngestOnSelectionFinalize) {
        const ingested = await getPartsMemoryService().ingestSelectionArtifact({
          cwd: projectDir,
          taskId: safeId,
          projectName: resolveProjectNameForMemory(projectDir),
          circuit: parsedCircuit,
          designMd: finalMd,
          metaLookup: getCachedPartMeta,
        });
        memoryIngested = { count: ingested.count, lcsc_ids: ingested.lcsc_ids };
      }
    } catch {
      // ignore: memory archive is best-effort
    }

    // 选型定稿的 BOM 料号同步触发公开参数库 Write-Through 沉淀（不阻塞交付）
    try {
      for (const comp of parsedCircuit.components) {
        if (comp.lcsc) {
          enqueueCatalogWriteThrough({
            lcscId: comp.lcsc,
            package: comp.pkg,
          });
        }
      }
    } catch {
      // best-effort
    }

    return {
      ok: true,
      finalized: true,
      task_id: safeId,
      status: 'selection_review',
      circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
      design_md_path: designPath.replace(/\\/g, '/'),
      file_sizes: {
        circuit_yaml_chars: normalizedYaml.length,
        design_md_chars: finalMd.length,
      },
      stats: report.stats,
      ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
      ...(memoryIngested ? { memory_ingested: memoryIngested } : {}),
    };
  }

  if (input.role === 'script') {
    const incomingText = (input.design_md && input.design_md.trim() ? input.design_md : summaryText).trim();
    if (input.script_status === 'blocked') {
      const blockerKind = (input.blocker_kind ?? '').trim();
      const suggestedFix = (input.suggested_fix ?? '').trim();
      if (!incomingText && !suggestedFix) {
        return {
          ok: false,
          finalized: false,
          blocked: false,
          task_id: safeId,
          error: '脚本上报施工阻塞（status="blocked"）时必须提供 summary / design_md 说明具体冲突与证据',
        };
      }
      const lines = [
        `\n\n## 施工阻塞上报（待主会话修正 · ${new Date().toISOString().slice(0, 19).replace('T', ' ')}）`,
        '',
        ...(blockerKind ? [`- **阻塞类别**: \`${blockerKind}\``] : []),
        ...(incomingText ? [`- **阻塞详情**: ${incomingText}`] : []),
        ...(suggestedFix ? [`- **建议修法**: ${suggestedFix}`] : []),
        '',
      ];
      const existing = await readTextIfExists(designPath);
      if (existing.trim()) {
        await fs.writeFile(designPath, existing.trimEnd() + lines.join('\n'), 'utf8');
      } else {
        await fs.writeFile(designPath, `# ${safeId} 施工记录${lines.join('\n')}`, 'utf8');
      }
      // Deliberately keep plan.yaml task status at its current state (e.g. 'scripting'), never 'completed'.
      return {
        ok: true,
        finalized: false,
        blocked: true,
        task_id: safeId,
        status: 'blocked',
        verdict: 'fail',
        design_md_path: designPath.replace(/\\/g, '/'),
        note: '施工阻塞已记录到 design.md（未标记 completed），正在自动唤醒主会话（编排）裁决修正。',
      };
    }

    if (!finalize) {
      if (!incomingText) {
        return {
          ok: false,
          finalized: false,
          task_id: safeId,
          error: '分步暂存施工记录（finalize=false）时需提供 design_md 或 summary',
        };
      }
      const existing = await readTextIfExists(designPath);
      const merged = mergeMarkdownContent(existing, incomingText, 'append');
      await fs.writeFile(designPath, merged, 'utf8');
      return {
        ok: true,
        finalized: false,
        task_id: safeId,
        updated_files: ['design.md'],
        file_sizes: { design_md_chars: merged.length },
        design_md_path: designPath.replace(/\\/g, '/'),
        note: '施工记录分片已追加到 design.md（尚未标记 completed）。写完后请调用 finalize=true 正式交付。',
      };
    }

    const section = `\n\n## 施工与回读自检记录\n\n${incomingText || '已完成施工与回读自检。'}\n`;
    const existing = await readTextIfExists(designPath);
    if (existing.trim()) {
      await fs.writeFile(designPath, existing.trimEnd() + section, 'utf8');
    } else {
      await fs.writeFile(designPath, `# ${safeId} 施工记录${section}`, 'utf8');
    }

    await updateTaskStatusIfPresent(projectDir, safeId, 'completed');

    return {
      ok: true,
      finalized: true,
      task_id: safeId,
      status: 'completed',
      design_md_path: designPath.replace(/\\/g, '/'),
    };
  }

  if (input.role === 'orchestrator') {
    const hasCircuit = Boolean(input.circuit_yaml && input.circuit_yaml.trim());
    const hasDesign = Boolean(input.design_md && input.design_md.trim());

    if (!finalize) {
      if (!hasCircuit && !hasDesign) {
        return {
          ok: false,
          finalized: false,
          task_id: safeId,
          error: '主会话分步暂存修订（finalize=false）至少需提供 circuit_yaml 或 design_md 之一',
        };
      }
      const updatedFiles: string[] = [];
      const fileSizes: Record<string, number> = {};
      if (hasCircuit) {
        const existingYaml = writeMode === 'append' ? await readTextIfExists(circuitPath) : '';
        const mergedYaml = mergeYamlContent(existingYaml, input.circuit_yaml!, writeMode);
        await fs.writeFile(circuitPath, mergedYaml, 'utf8');
        updatedFiles.push('circuit.yaml');
        fileSizes.circuit_yaml_chars = mergedYaml.length;
      }
      if (hasDesign) {
        const existingMd = writeMode === 'append' ? await readTextIfExists(designPath) : '';
        const mergedMd = mergeMarkdownContent(existingMd, input.design_md!, writeMode);
        await fs.writeFile(designPath, mergedMd, 'utf8');
        updatedFiles.push('design.md');
        fileSizes.design_md_chars = mergedMd.length;
      }
      return {
        ok: true,
        finalized: false,
        task_id: safeId,
        updated_files: updatedFiles,
        file_sizes: fileSizes,
        ...(hasCircuit ? { circuit_yaml_path: circuitPath.replace(/\\/g, '/') } : {}),
        ...(hasDesign ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
        note: `主会话已按 ${writeMode} 暂存 ${updatedFiles.join(' / ')}，请写完后调用 finalize=true 完成校验。`,
      };
    }

    const existingYaml = await readTextIfExists(circuitPath);
    const shouldValidateCircuit = hasCircuit || (!hasDesign && Boolean(existingYaml.trim()));
    if (!shouldValidateCircuit && !hasDesign) {
      return {
        ok: false,
        finalized: false,
        task_id: safeId,
        error: '主会话修订模块产物至少需提供 circuit_yaml 或 design_md 之一（或先用 finalize=false 暂存）',
      };
    }

    let stats: CircuitValidationReport['stats'] | undefined;
    let warnings: string[] | undefined;
    const updatedFiles: string[] = [];

    if (shouldValidateCircuit) {
      const candidateYaml = hasCircuit
        ? mergeYamlContent(existingYaml, input.circuit_yaml!, writeMode)
        : existingYaml;
      let parsedCircuit: CircuitYaml;
      try {
        parsedCircuit = parseCircuitYaml(candidateYaml);
      } catch (err) {
        return {
          ok: false,
          finalized: false,
          task_id: safeId,
          error: `circuit.yaml 校验失败: ${formatYamlValidationError(err)}`,
        };
      }
      const wsRefs = await collectWorkspaceExistingRefs(projectDir, safeId);
      const report = validateCircuitDesign(parsedCircuit, {
        existingRefsByOtherModules: wsRefs.ownerByRef,
        occupiedNumsByPrefix: wsRefs.occupiedNumsByPrefix,
      });
      if (report.errors.length > 0) {
        return {
          ok: false,
          finalized: false,
          task_id: safeId,
          stats: report.stats,
          validation_errors: report.errors,
          ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
          error: `circuit.yaml 电气自检未通过（${report.errors.length} 项硬错误），已拒绝写入，请修正后重试`,
        };
      }
      await fs.writeFile(circuitPath, stringifyCircuitYaml(parsedCircuit), 'utf8');
      updatedFiles.push('circuit.yaml');
      stats = report.stats;
      if (report.warnings.length > 0) warnings = report.warnings;
    }

    if (hasDesign) {
      const existingMd = writeMode === 'append' ? await readTextIfExists(designPath) : '';
      const finalMd = mergeMarkdownContent(existingMd, input.design_md!, writeMode);
      await fs.writeFile(designPath, finalMd, 'utf8');
      updatedFiles.push('design.md');
    }

    return {
      ok: true,
      finalized: true,
      task_id: safeId,
      updated_files: updatedFiles,
      ...(shouldValidateCircuit ? { circuit_yaml_path: circuitPath.replace(/\\/g, '/') } : {}),
      ...(hasDesign ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
      ...(stats ? { stats } : {}),
      ...(warnings ? { warnings } : {}),
      note: '主会话受控修订已落盘（保持任务当前状态不变）。',
    };
  }

  return { ok: false, finalized: false, task_id: safeId, error: `角色 ${input.role} 不支持 submit_artifact` };
}

async function updateTaskStatusIfPresent(
  projectDir: string,
  taskId: string,
  nextStatus: PlanYaml['tasks'][number]['status'],
): Promise<void> {
  const { plan } = await readPlanFiles(projectDir);
  if (!plan) return;
  const target = plan.tasks.find((t) => t.id === taskId);
  if (!target) return;
  target.status = nextStatus;
  const yamlPath = path.join(projectDir, '.eda-agent', 'plan.yaml');
  await fs.writeFile(yamlPath, stringifyPlanYaml(plan), 'utf8');
}

export async function setPlanTaskStatus(
  projectDir: string,
  taskId: string,
  nextStatus: PlanYaml['tasks'][number]['status'],
): Promise<{ ok: boolean; task_id: string; status?: string; error?: string }> {
  const { plan } = await readPlanFiles(projectDir);
  if (!plan) {
    return { ok: false, task_id: taskId, error: '当前项目尚未创建 .eda-agent/plan.yaml' };
  }
  const target = plan.tasks.find((t) => t.id === taskId);
  if (!target) {
    return { ok: false, task_id: taskId, error: `plan.yaml 中未找到任务 ${taskId}` };
  }
  target.status = nextStatus;
  const yamlPath = path.join(projectDir, '.eda-agent', 'plan.yaml');
  await fs.writeFile(yamlPath, stringifyPlanYaml(plan), 'utf8');
  return { ok: true, task_id: taskId, status: nextStatus };
}

export interface NeedsBuildComponentSummary {
  ref: string;
  part?: string;
  pkg?: string;
  category: 'ic' | 'module' | 'connector' | 'other';
  mpn?: string;
  datasheet_path?: string;
  pinout_page?: number;
  land_pattern_page?: number;
  source_note?: string;
  pins?: Record<string, string>;
  note?: string;
}

export interface ModuleLibraryStatusResult {
  ok: boolean;
  task_id: string;
  ready: boolean;
  needs_build: NeedsBuildComponentSummary[];
  custom_built: Array<{
    ref: string;
    part?: string;
    eda_device_uuid?: string;
    library_uuid?: string;
    tier?: number;
    render_symbol_path?: string;
    render_footprint_path?: string;
    human_confirmed?: boolean;
  }>;
  error?: string;
}

export async function inspectModuleLibraryStatus(
  projectDir: string,
  taskId: string,
): Promise<ModuleLibraryStatusResult> {
  let safeId: string;
  try {
    safeId = sanitizeTaskId(taskId);
  } catch (err) {
    return {
      ok: false,
      task_id: taskId,
      ready: false,
      needs_build: [],
      custom_built: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const circuitPath = path.join(projectDir, '.eda-agent', 'modules', safeId, 'circuit.yaml');
  let circuitText: string;
  try {
    circuitText = await fs.readFile(circuitPath, 'utf8');
  } catch {
    return {
      ok: false,
      task_id: safeId,
      ready: false,
      needs_build: [],
      custom_built: [],
      error: `未找到模块 ${safeId} 的 circuit.yaml`,
    };
  }
  let parsed: CircuitYaml;
  try {
    parsed = parseCircuitYaml(circuitText);
  } catch (err) {
    return {
      ok: false,
      task_id: safeId,
      ready: false,
      needs_build: [],
      custom_built: [],
      error: `circuit.yaml 解析失败: ${formatYamlValidationError(err)}`,
    };
  }

  const needsBuild: NeedsBuildComponentSummary[] = [];
  const customBuilt: ModuleLibraryStatusResult['custom_built'] = [];

  for (const c of parsed.components) {
    if (c.dnp) continue;
    if (c.library_status === 'needs_build') {
      needsBuild.push({
        ref: c.ref,
        ...(c.part ? { part: c.part } : {}),
        ...(c.pkg ? { pkg: c.pkg } : {}),
        category: c.custom_device_spec?.category ?? 'ic',
        ...(c.custom_device_spec?.mpn ? { mpn: c.custom_device_spec.mpn } : {}),
        ...(c.custom_device_spec?.datasheet_path ? { datasheet_path: c.custom_device_spec.datasheet_path } : {}),
        ...(c.custom_device_spec?.pinout_page ? { pinout_page: c.custom_device_spec.pinout_page } : {}),
        ...(c.custom_device_spec?.land_pattern_page ? { land_pattern_page: c.custom_device_spec.land_pattern_page } : {}),
        ...(c.custom_device_spec?.source_note ? { source_note: c.custom_device_spec.source_note } : {}),
        ...(c.pins ? { pins: c.pins } : {}),
        ...(c.note ? { note: c.note } : {}),
      });
    } else if (c.library_status === 'custom_built') {
      customBuilt.push({
        ref: c.ref,
        ...(c.part ? { part: c.part } : {}),
        ...(c.eda_device_uuid ? { eda_device_uuid: c.eda_device_uuid } : {}),
        ...(c.library_uuid ? { library_uuid: c.library_uuid } : {}),
        ...(c.custom_device_spec?.tier ? { tier: c.custom_device_spec.tier } : {}),
        ...(c.custom_device_spec?.render_symbol_path ? { render_symbol_path: c.custom_device_spec.render_symbol_path } : {}),
        ...(c.custom_device_spec?.render_footprint_path ? { render_footprint_path: c.custom_device_spec.render_footprint_path } : {}),
        ...(c.custom_device_spec?.human_confirmed !== undefined ? { human_confirmed: c.custom_device_spec.human_confirmed } : {}),
      });
    }
  }

  return {
    ok: true,
    task_id: safeId,
    ready: needsBuild.length === 0,
    needs_build: needsBuild,
    custom_built: customBuilt,
  };
}

export interface CompleteModuleLibraryBuildInput {
  task_id: string;
  built_devices: Array<{
    ref: string;
    device_uuid: string;
    library_uuid: string;
    symbol_uuid?: string;
    footprint_uuid?: string;
    tier?: 1 | 2 | 3;
    render_symbol_path?: string;
    render_footprint_path?: string;
    human_confirmed?: boolean;
    note?: string;
  }>;
  summary?: string;
}

export interface CompleteModuleLibraryBuildResult {
  ok: boolean;
  task_id: string;
  patched_refs: string[];
  remaining_needs_build: string[];
  all_ready: boolean;
  circuit_yaml_path?: string;
  warnings?: string[];
  error?: string;
}

/**
 * Atomically patch a module's `circuit.yaml` with server-verified custom devices built by S2.5 (`library`).
 * Every `(device_uuid, library_uuid)` MUST exist in `.eda-agent/custom-lib/manifest.json` so S2.5 cannot
 * fabricate unverified UUIDs.
 */
export async function completeModuleLibraryBuild(
  projectDir: string,
  input: CompleteModuleLibraryBuildInput,
): Promise<CompleteModuleLibraryBuildResult> {
  let safeId: string;
  try {
    safeId = sanitizeTaskId(input.task_id || '');
  } catch (err) {
    return {
      ok: false,
      task_id: input.task_id || '',
      patched_refs: [],
      remaining_needs_build: [],
      all_ready: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const builtList = Array.isArray(input.built_devices) ? input.built_devices : [];
  if (builtList.length === 0) {
    return {
      ok: false,
      task_id: safeId,
      patched_refs: [],
      remaining_needs_build: [],
      all_ready: false,
      error: 'built_devices 不能为空，请传入本次已建库的器件列表 [{ ref, device_uuid, library_uuid }]',
    };
  }

  const circuitPath = path.join(projectDir, '.eda-agent', 'modules', safeId, 'circuit.yaml');
  let circuitText: string;
  try {
    circuitText = await fs.readFile(circuitPath, 'utf8');
  } catch {
    return {
      ok: false,
      task_id: safeId,
      patched_refs: [],
      remaining_needs_build: [],
      all_ready: false,
      error: `未找到模块 ${safeId} 的 circuit.yaml，无法回填器件 UUID`,
    };
  }

  let parsed: CircuitYaml;
  try {
    parsed = parseCircuitYaml(circuitText);
  } catch (err) {
    return {
      ok: false,
      task_id: safeId,
      patched_refs: [],
      remaining_needs_build: [],
      all_ready: false,
      error: `circuit.yaml 解析失败: ${formatYamlValidationError(err)}`,
    };
  }

  const manifest = readCustomLibraryManifestSync(projectDir);
  const patchedRefs: string[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const item of builtList) {
    const ref = String(item.ref ?? '').trim();
    const devUuid = String(item.device_uuid ?? '').trim();
    const libUuid = String(item.library_uuid ?? '').trim();
    if (!ref || !devUuid || !libUuid) {
      errors.push(`built_devices 项缺少 ref / device_uuid / library_uuid`);
      continue;
    }

    const comp = parsed.components.find((c) => c.ref.trim().toUpperCase() === ref.toUpperCase());
    if (!comp) {
      errors.push(`模块 ${safeId} 的 circuit.yaml 中未找到位号 "${ref}"`);
      continue;
    }

    const manifestHit = manifest.entries.find(
      (e) => e.device_uuid === devUuid && e.library_uuid === libUuid,
    );
    if (!manifestHit) {
      errors.push(
        `位号 ${ref} 的器件 UUID (${devUuid} @ ${libUuid}) 未在 .eda-agent/custom-lib/manifest.json 中登记；请先通过 eda_lib_build_device 真实建库并校验通过`,
      );
      continue;
    }

    if (manifestHit.requires_human_review && item.human_confirmed !== true && !manifestHit.human_confirmed) {
      warnings.push(
        `位号 ${ref} (${manifestHit.device_name}, Tier ${manifestHit.tier}/${manifestHit.category}) 标记为需人工视觉确认，请确保已通过 ask_user 展示渲染图获用户确认`,
      );
    }

    comp.eda_device_uuid = devUuid;
    comp.library_uuid = libUuid;
    comp.library_status = 'custom_built';
    comp.custom_device_spec = {
      category: comp.custom_device_spec?.category ?? manifestHit.category,
      ...(comp.custom_device_spec ?? {}),
      ...(manifestHit.mpn ? { mpn: manifestHit.mpn } : {}),
      ...(manifestHit.datasheet_path ? { datasheet_path: manifestHit.datasheet_path } : {}),
      ...(manifestHit.pinout_page ? { pinout_page: manifestHit.pinout_page } : {}),
      ...(manifestHit.land_pattern_page ? { land_pattern_page: manifestHit.land_pattern_page } : {}),
      ...(manifestHit.source_note ? { source_note: manifestHit.source_note } : {}),
      tier: item.tier ?? manifestHit.tier,
      symbol_uuid: item.symbol_uuid ?? manifestHit.symbol_uuid,
      footprint_uuid: item.footprint_uuid ?? manifestHit.footprint_uuid,
      ...(manifestHit.tier === 1
        ? {
            reused_footprint_uuid: manifestHit.footprint_uuid,
            reused_footprint_lib: manifestHit.footprint_library_uuid,
          }
        : {}),
      ...(item.render_symbol_path ?? manifestHit.render_symbol_path
        ? { render_symbol_path: item.render_symbol_path ?? manifestHit.render_symbol_path }
        : {}),
      ...(item.render_footprint_path ?? manifestHit.render_footprint_path
        ? { render_footprint_path: item.render_footprint_path ?? manifestHit.render_footprint_path }
        : {}),
      human_confirmed: item.human_confirmed === true || manifestHit.human_confirmed === true,
    };
    if (item.note?.trim()) {
      comp.note = comp.note ? `${comp.note}；[S2.5建库] ${item.note.trim()}` : `[S2.5建库] ${item.note.trim()}`;
    }
    patchedRefs.push(comp.ref);
  }

  if (errors.length > 0) {
    return {
      ok: false,
      task_id: safeId,
      patched_refs: [],
      remaining_needs_build: parsed.components
        .filter((c) => !c.dnp && c.library_status === 'needs_build')
        .map((c) => c.ref),
      all_ready: false,
      error: `回填校验失败（未修改 circuit.yaml）: ${errors.join('；')}`,
    };
  }

  const wsRefs = await collectWorkspaceExistingRefs(projectDir, safeId);
  const report = validateCircuitDesign(parsed, {
    existingRefsByOtherModules: wsRefs.ownerByRef,
    occupiedNumsByPrefix: wsRefs.occupiedNumsByPrefix,
  });
  if (report.errors.length > 0) {
    return {
      ok: false,
      task_id: safeId,
      patched_refs: [],
      remaining_needs_build: parsed.components
        .filter((c) => !c.dnp && c.library_status === 'needs_build')
        .map((c) => c.ref),
      all_ready: false,
      error: `回填后 circuit.yaml 校验未通过: ${report.errors.join('；')}`,
    };
  }

  await fs.writeFile(circuitPath, stringifyCircuitYaml(parsed), 'utf8');

  const remainingNeedsBuild = parsed.components
    .filter((c) => !c.dnp && c.library_status === 'needs_build')
    .map((c) => c.ref);

  return {
    ok: true,
    task_id: safeId,
    patched_refs: patchedRefs,
    remaining_needs_build: remainingNeedsBuild,
    all_ready: remainingNeedsBuild.length === 0,
    circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function readModuleArtifactSummary(
  projectDir: string,
  taskId: string,
): Promise<{
  ok: boolean;
  exists: boolean;
  circuit_yaml_path?: string;
  design_md_path?: string;
  stats?: CircuitValidationReport['stats'];
  plan_changes?: string[];
  ports?: string[];
  needs_build_refs?: string[];
  custom_built_refs?: string[];
  needs_build_specs?: NeedsBuildComponentSummary[];
  error?: string;
}> {
  let safeId: string;
  try {
    safeId = sanitizeTaskId(taskId);
  } catch (err) {
    return { ok: false, exists: false, error: err instanceof Error ? err.message : String(err) };
  }
  const modDir = path.join(projectDir, '.eda-agent', 'modules', safeId);
  const circuitPath = path.join(modDir, 'circuit.yaml');
  const designPath = path.join(modDir, 'design.md');

  let circuitText: string | null = null;
  let hasDesignMd = false;
  try {
    circuitText = await fs.readFile(circuitPath, 'utf8');
  } catch {
    circuitText = null;
  }
  try {
    await fs.access(designPath);
    hasDesignMd = true;
  } catch {
    hasDesignMd = false;
  }

  if (!circuitText && !hasDesignMd) {
    return { ok: true, exists: false };
  }

  if (!circuitText) {
    return {
      ok: true,
      exists: true,
      design_md_path: designPath.replace(/\\/g, '/'),
    };
  }

  try {
    const parsed = parseCircuitYaml(circuitText);
    const report = validateCircuitDesign(parsed);
    const needsBuildSpecs: NeedsBuildComponentSummary[] = [];
    const customBuiltRefs: string[] = [];
    for (const c of parsed.components) {
      if (c.dnp) continue;
      if (c.library_status === 'needs_build') {
        needsBuildSpecs.push({
          ref: c.ref,
          ...(c.part ? { part: c.part } : {}),
          ...(c.pkg ? { pkg: c.pkg } : {}),
          category: c.custom_device_spec?.category ?? 'ic',
          ...(c.custom_device_spec?.mpn ? { mpn: c.custom_device_spec.mpn } : {}),
          ...(c.custom_device_spec?.datasheet_path ? { datasheet_path: c.custom_device_spec.datasheet_path } : {}),
          ...(c.custom_device_spec?.pinout_page ? { pinout_page: c.custom_device_spec.pinout_page } : {}),
          ...(c.custom_device_spec?.land_pattern_page ? { land_pattern_page: c.custom_device_spec.land_pattern_page } : {}),
          ...(c.custom_device_spec?.source_note ? { source_note: c.custom_device_spec.source_note } : {}),
          ...(c.pins ? { pins: c.pins } : {}),
          ...(c.note ? { note: c.note } : {}),
        });
      } else if (c.library_status === 'custom_built') {
        customBuiltRefs.push(c.ref);
      }
    }
    return {
      ok: true,
      exists: true,
      circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
      ...(hasDesignMd ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
      stats: report.stats,
      plan_changes: parsed.plan_changes,
      ports: parsed.ports.map((p) => `${p.name} (${p.dir}${p.spec ? `: ${p.spec}` : ''})`),
      needs_build_refs: needsBuildSpecs.map((s) => s.ref),
      custom_built_refs: customBuiltRefs,
      ...(needsBuildSpecs.length > 0 ? { needs_build_specs: needsBuildSpecs } : {}),
    };
  } catch (err) {
    return {
      ok: true,
      exists: true,
      circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
      ...(hasDesignMd ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
      error: `circuit.yaml 解析异常: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export interface ModuleBlueprintSyncPatch {
  ports_rename?: Record<string, string>;
  ports_upsert?: Array<{ name: string; dir?: 'in' | 'out' | 'inout' | 'power'; spec?: string }>;
  ports_delete?: string[];
  nets_rename?: Record<string, string>;
  nets_upsert?: Record<string, string[]>;
  nets_delete?: string[];
  add_plan_changes?: string[];
  component_notes?: Record<string, string>;
}

/**
 * Compare BOM-identity fields of `oldDoc.components` vs `newDoc.components` to enforce
 * the S4 audit redline ("SCH 审计严禁增删 BOM、换料或篡改器件 value/pkg/lcsc/dnp").
 * Non-BOM documentation fields (`note`, `pins`, `datasheet_refs`) are intentionally allowed.
 */
export function diffAuditBomInvariance(oldDoc: CircuitYaml, newDoc: CircuitYaml): string[] {
  const diffs: string[] = [];
  const normStr = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const toMap = (doc: CircuitYaml) => {
    const map = new Map<string, CircuitYaml['components'][number]>();
    for (const c of doc.components ?? []) {
      map.set(c.ref.trim().toUpperCase(), c);
    }
    return map;
  };
  const oldMap = toMap(oldDoc);
  const newMap = toMap(newDoc);

  for (const [refKey, oldC] of oldMap.entries()) {
    const newC = newMap.get(refKey);
    if (!newC) {
      diffs.push(`删除了 BOM 器件 ${oldC.ref}`);
      continue;
    }
    const checks: Array<[string, string | boolean, string | boolean]> = [
      ['part', normStr(oldC.part), normStr(newC.part)],
      ['value', normStr(oldC.value), normStr(newC.value)],
      ['lcsc', normStr(oldC.lcsc).toUpperCase(), normStr(newC.lcsc).toUpperCase()],
      ['eda_device_uuid', normStr(oldC.eda_device_uuid), normStr(newC.eda_device_uuid)],
      ['library_uuid', normStr(oldC.library_uuid), normStr(newC.library_uuid)],
      ['pkg', normStr(oldC.pkg), normStr(newC.pkg)],
      ['dnp', Boolean(oldC.dnp), Boolean(newC.dnp)],
      ['short_flag', Boolean(oldC.short_flag), Boolean(newC.short_flag)],
      ['library_status', normStr(oldC.library_status), normStr(newC.library_status)],
    ];
    for (const [field, before, after] of checks) {
      if (before !== after) {
        diffs.push(`${oldC.ref}.${field}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
      }
    }
  }
  for (const [refKey, newC] of newMap.entries()) {
    if (!oldMap.has(refKey)) {
      diffs.push(`新增了 BOM 器件 ${newC.ref}`);
    }
  }
  return diffs;
}

/**
 * Safely synchronize an existing module's `.eda-agent/modules/<task_id>/circuit.yaml`
 * without altering plan task status.
 * - Supports either a full `circuit_yaml` string OR a structured incremental `patch`
 *   (ideal for large multi-hundred-line SoC blueprints like RK3399 T7).
 * - For `role === 'audit'`, enforces strict server-side BOM invariance: adding/removing components
 *   or changing `part`/`value`/`lcsc`/`eda_device_uuid`/`library_uuid`/`pkg`/`dnp`/`short_flag`/`library_status`
 *   is hard-rejected while `ports`, `nets`, `plan_changes`, and documentation notes sync cleanly.
 */
export async function syncModuleBlueprint(
  projectDir: string,
  input: {
    task_id: string;
    role: AgentRole | 'general';
    circuit_yaml?: string;
    patch?: ModuleBlueprintSyncPatch;
    summary?: string;
  },
): Promise<{
  ok: boolean;
  task_id: string;
  circuit_yaml_path?: string;
  bom_verified_unchanged?: boolean;
  bom_diff?: string[];
  validation_errors?: string[];
  warnings?: string[];
  changes?: {
    ports_before: number;
    ports_after: number;
    nets_before: number;
    nets_after: number;
    plan_changes_added: number;
  };
  stats?: CircuitValidationReport['stats'];
  note?: string;
  error?: string;
}> {
  const safeId = sanitizeTaskId(input.task_id ?? '');
  if (!safeId) {
    return { ok: false, task_id: String(input.task_id ?? ''), error: '缺少合法的 task_id' };
  }

  const modDir = path.join(projectDir, '.eda-agent', 'modules', safeId);
  const circuitPath = path.join(modDir, 'circuit.yaml');
  const existingText = await readTextIfExists(circuitPath);
  if (!existingText.trim()) {
    return {
      ok: false,
      task_id: safeId,
      error: `未找到模块蓝图文件 .eda-agent/modules/${safeId}/circuit.yaml（本工具仅用于同步已有模块蓝图）`,
    };
  }

  let oldDoc: CircuitYaml;
  try {
    oldDoc = parseCircuitYaml(existingText);
  } catch (err) {
    return {
      ok: false,
      task_id: safeId,
      error: `现有 circuit.yaml 解析失败: ${formatYamlValidationError(err)}`,
    };
  }

  const hasFullYaml = typeof input.circuit_yaml === 'string' && input.circuit_yaml.trim().length > 0;
  const hasPatch = Boolean(input.patch && typeof input.patch === 'object');
  if (!hasFullYaml && !hasPatch) {
    return {
      ok: false,
      task_id: safeId,
      error: '必须提供 circuit_yaml（完整文本）或 patch（结构化增量补丁）之一',
    };
  }

  let candidateDoc: CircuitYaml;
  if (hasFullYaml) {
    try {
      candidateDoc = parseCircuitYaml(input.circuit_yaml!);
    } catch (err) {
      return {
        ok: false,
        task_id: safeId,
        error: `新 circuit_yaml 校验失败: ${formatYamlValidationError(err)}`,
      };
    }
  } else {
    // Deep clone existing parsed doc and apply structured patch cleanly
    const draft = structuredClone(oldDoc) as Record<string, unknown>;
    const p = input.patch!;
    const ports = Array.isArray(draft.ports)
      ? (draft.ports as Array<{ name: string; dir: 'in' | 'out' | 'inout' | 'power'; spec?: string }>)
      : [];
    const nets =
      draft.nets && typeof draft.nets === 'object' && !Array.isArray(draft.nets)
        ? ({ ...(draft.nets as Record<string, string[]>) })
        : {};
    const planChanges = Array.isArray(draft.plan_changes)
      ? [...(draft.plan_changes as string[])]
      : [];

    // 1. Rename ports (and automatically rename matching net key if nets_rename did not override it)
    const explicitNetRenames = new Set(Object.keys(p.nets_rename ?? {}));
    if (p.ports_rename && typeof p.ports_rename === 'object') {
      for (const [rawFrom, rawTo] of Object.entries(p.ports_rename)) {
        const from = rawFrom.trim();
        const to = String(rawTo ?? '').trim();
        if (!from || !to || from === to) continue;
        const alreadyTo = ports.some((pt) => pt.name === to);
        for (let i = ports.length - 1; i >= 0; i--) {
          if (ports[i].name === from) {
            if (alreadyTo) ports.splice(i, 1);
            else ports[i] = { ...ports[i], name: to };
          }
        }
        if (!explicitNetRenames.has(from) && Object.prototype.hasOwnProperty.call(nets, from)) {
          const prevPins = nets[from] ?? [];
          delete nets[from];
          if (Object.prototype.hasOwnProperty.call(nets, to)) {
            nets[to] = Array.from(new Set([...(nets[to] ?? []), ...prevPins]));
          } else {
            nets[to] = prevPins;
          }
        }
      }
    }

    // 2. Delete ports
    if (Array.isArray(p.ports_delete) && p.ports_delete.length > 0) {
      const delSet = new Set(p.ports_delete.map((s) => String(s ?? '').trim()).filter(Boolean));
      for (let i = ports.length - 1; i >= 0; i--) {
        if (delSet.has(ports[i].name)) ports.splice(i, 1);
      }
    }

    // 3. Upsert ports (update spec/dir or append new port)
    if (Array.isArray(p.ports_upsert)) {
      for (const item of p.ports_upsert) {
        const name = String(item?.name ?? '').trim();
        if (!name) continue;
        const idx = ports.findIndex((pt) => pt.name === name);
        if (idx >= 0) {
          ports[idx] = {
            ...ports[idx],
            ...(item.dir ? { dir: item.dir } : {}),
            ...(item.spec !== undefined ? { spec: item.spec } : {}),
          };
        } else {
          ports.push({
            name,
            dir: item.dir ?? 'inout',
            ...(item.spec !== undefined ? { spec: item.spec } : {}),
          });
        }
      }
    }

    // 4. Rename nets
    if (p.nets_rename && typeof p.nets_rename === 'object') {
      for (const [rawFrom, rawTo] of Object.entries(p.nets_rename)) {
        const from = rawFrom.trim();
        const to = String(rawTo ?? '').trim();
        if (!from || !to || from === to) continue;
        if (Object.prototype.hasOwnProperty.call(nets, from)) {
          const prevPins = nets[from] ?? [];
          delete nets[from];
          nets[to] = Object.prototype.hasOwnProperty.call(nets, to)
            ? Array.from(new Set([...(nets[to] ?? []), ...prevPins]))
            : prevPins;
        }
      }
    }

    // 5. Delete nets
    if (Array.isArray(p.nets_delete)) {
      for (const rawName of p.nets_delete) {
        const name = String(rawName ?? '').trim();
        if (name) delete nets[name];
      }
    }

    // 6. Upsert nets
    if (p.nets_upsert && typeof p.nets_upsert === 'object') {
      for (const [rawName, rawPins] of Object.entries(p.nets_upsert)) {
        const name = rawName.trim();
        if (!name || !Array.isArray(rawPins)) continue;
        nets[name] = rawPins.map((s) => String(s ?? '').trim()).filter(Boolean);
      }
    }

    // 7. Append plan_changes notes
    if (Array.isArray(p.add_plan_changes)) {
      for (const note of p.add_plan_changes) {
        const s = String(note ?? '').trim();
        if (s && !planChanges.includes(s)) planChanges.push(s);
      }
    }

    // 8. Non-BOM component documentation notes only
    if (p.component_notes && typeof p.component_notes === 'object' && Array.isArray(draft.components)) {
      const comps = draft.components as Array<Record<string, unknown>>;
      for (const [rawRef, rawNote] of Object.entries(p.component_notes)) {
        const targetRef = rawRef.trim().toUpperCase();
        const hit = comps.find((c) => String(c.ref ?? '').trim().toUpperCase() === targetRef);
        if (hit) {
          hit.note = String(rawNote ?? '').trim();
        }
      }
    }

    draft.ports = ports;
    draft.nets = nets;
    draft.plan_changes = planChanges;

    try {
      candidateDoc = parseCircuitYaml(stringifyCircuitYaml(draft as CircuitYaml));
    } catch (err) {
      return {
        ok: false,
        task_id: safeId,
        error: `应用补丁后 circuit.yaml Schema 校验失败: ${formatYamlValidationError(err)}`,
      };
    }
  }

  // Server-side BOM invariance guard for `audit` role (cannot be bypassed!)
  const bomDiff = diffAuditBomInvariance(oldDoc, candidateDoc);
  if (input.role === 'audit' && bomDiff.length > 0) {
    return {
      ok: false,
      task_id: safeId,
      bom_verified_unchanged: false,
      bom_diff: bomDiff,
      error: `权限限制：审计角色 (audit) 同步 circuit.yaml 严禁增删 BOM 器件或修改 part/value/lcsc/pkg/dnp/UUID（检测到 ${bomDiff.length} 处 BOM 变更：${bomDiff.slice(0, 5).join('；')}）`,
    };
  }

  const wsRefs = await collectWorkspaceExistingRefs(projectDir, safeId);
  const report = validateCircuitDesign(candidateDoc, {
    existingRefsByOtherModules: wsRefs.ownerByRef,
    occupiedNumsByPrefix: wsRefs.occupiedNumsByPrefix,
  });
  if (report.errors.length > 0) {
    return {
      ok: false,
      task_id: safeId,
      validation_errors: report.errors,
      warnings: report.warnings,
      error: `circuit.yaml 校验未通过（${report.errors.length} 项错误）：${report.errors.slice(0, 3).join('；')}`,
    };
  }

  const canonicalYaml = stringifyCircuitYaml(candidateDoc);
  await fs.writeFile(circuitPath, canonicalYaml, 'utf8');

  const oldPlanChangesCount = Array.isArray(oldDoc.plan_changes) ? oldDoc.plan_changes.length : 0;
  const newPlanChangesCount = Array.isArray(candidateDoc.plan_changes) ? candidateDoc.plan_changes.length : 0;
  return {
    ok: true,
    task_id: safeId,
    circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
    bom_verified_unchanged: bomDiff.length === 0,
    ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
    changes: {
      ports_before: oldDoc.ports.length,
      ports_after: candidateDoc.ports.length,
      nets_before: Object.keys(oldDoc.nets ?? {}).length,
      nets_after: Object.keys(candidateDoc.nets ?? {}).length,
      plan_changes_added: Math.max(0, newPlanChangesCount - oldPlanChangesCount),
    },
    stats: report.stats,
    note: `已同步更新 .eda-agent/modules/${safeId}/circuit.yaml（BOM 器件保持 100% 不变，任务状态不变${input.summary?.trim() ? `；摘要：${input.summary.trim()}` : ''}），现在可重跑 eda_sch_audit(compare_blueprints=true) 完成蓝图闭环核验。`,
  };
}
