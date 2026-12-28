import type { BoundsNm } from '../padBounds.js';
import type { PointNm } from '../peripheralTypes.js';
import { sanitizeTabField } from './wireCodec.js';
import { findEdaCoreBinary, getSharedWorker } from './worker.js';

// ---------------------------------------------------------------------------
// Pure Safe-Rust Deterministic SI/PI Geometry Audits (`SIPI_AUDIT ... END`)
// ---------------------------------------------------------------------------

export type SiPiAuditVerdict = 'Pass' | 'Fail' | 'Unknown' | 'Na' | 'Waived';

export type SiPiAuditRequest =
  | {
      mode: 'DECOUPLE_LOOP';
      ruleId: string;
      icRef: string;
      capRef: string;
      maxLoopAreaMm2: number;
      hasReferencePlaneGeometry: boolean;
      hasContinuousReturnCopper: boolean;
      loopVertices: Array<{ xNm: number; yNm: number; zNm: number }>;
    }
  | {
      mode: 'DIFF_PAIR';
      ruleId: string;
      pairName: string;
      maxSkewMm: number;
      minEdgeGapMm: number;
      maxEdgeGapMm: number;
      minParallelRatio: number;
      cosAngleMin?: number;
      maxUncoupledSpanMm?: number | null;
      posViaHeightNm?: number;
      negViaHeightNm?: number;
      posSegments: Array<{ a: PointNm; b: PointNm; layer: number; widthNm: number; refPlaneId: number }>;
      negSegments: Array<{ a: PointNm; b: PointNm; layer: number; widthNm: number; refPlaneId: number }>;
      posVias?: Array<{ center: PointNm; layers: number[]; heightNm: number }>;
      negVias?: Array<{ center: PointNm; layers: number[]; heightNm: number }>;
    }
  | {
      mode: 'CRYSTAL_GUARD';
      ruleId: string;
      crystalRef: string;
      sensitiveLayer: number;
      keepoutClearanceMm: number;
      requireClosedGuardRing?: boolean;
      guardRingConnectedToGnd?: boolean;
      maxGuardViaSpacingMm?: number;
      sensitivePoints: PointNm[];
      foreignSegments: Array<{ id: string; net: string; layer: number; a: PointNm; b: PointNm; widthNm: number }>;
      guardRingPoly?: PointNm[];
      guardViaPoints?: PointNm[];
    }
  | {
      mode: 'MISSING_COMP';
      ruleId: string;
      slots: Array<{
        slotId: string;
        railNet: string;
        returnNet: string;
        anchorPt: PointNm;
        minValue: number;
        maxValue: number;
        maxDistanceMm: number;
      }>;
      installed: Array<{
        refDes: string;
        netA: string;
        netB: string;
        center: PointNm;
        value: number | null;
        dnp?: boolean;
        shareCapacity?: number;
      }>;
    }
  | {
      mode: 'REF_RETURN';
      ruleId: string;
      minVoidClearanceMm: number;
      minPlaneEdgeMm: number;
      maxReturnViaDistMm: number;
      maxViaStubMm?: number | null;
      refPlaneBounds?: BoundsNm | null;
      refPlaneVoids?: BoundsNm[];
      signalTraces: Array<{ id: string; layer: number; a: PointNm; b: PointNm; widthNm: number }>;
      transitions?: Array<{ id: string; center: PointNm; fromLayer: number; toLayer: number; viaStubMm?: number | null }>;
      gndReturnVias?: PointNm[] | null;
    }
  | {
      mode: 'THERMAL_PAD';
      ruleId: string;
      epadBounds: BoundsNm;
      minInPadVias: number;
      minDensityPerMm2: number;
      maxCoverageRadiusMm: number;
      requireSolidConnection: boolean;
      vias: Array<{ id: string; center: PointNm; drillNm: number; solidConnected?: boolean | null }>;
    };

export interface SiPiAuditResponse {
  ok: boolean;
  mode: SiPiAuditRequest['mode'];
  status: SiPiAuditVerdict;
  ruleId: string;
  observedLo: number | null;
  observedHi: number | null;
  limit: number | null;
  unit: string;
  witness: string;
  entityIds: string[];
  missing: string[];
  metrics: Record<string, string>;
  durationMs: number;
  error?: string;
}

function serializeSiPiAuditRequest(req: SiPiAuditRequest): string {
  const lines: string[] = [];
  const f = (v: number) => (Number.isFinite(v) ? String(v) : '0');
  const i = (v: number) => String(Math.round(Number.isFinite(v) ? v : 0));
  switch (req.mode) {
    case 'DECOUPLE_LOOP':
      lines.push(
        `SIPI_AUDIT DECOUPLE_LOOP\t${sanitizeTabField(req.ruleId)}\t${sanitizeTabField(req.icRef)}\t${sanitizeTabField(req.capRef)}\t${f(req.maxLoopAreaMm2)}\t${req.hasReferencePlaneGeometry ? 1 : 0}\t${req.hasContinuousReturnCopper ? 1 : 0}`,
      );
      for (const pt of req.loopVertices) {
        lines.push(`PT3\t${i(pt.xNm)}\t${i(pt.yNm)}\t${i(pt.zNm)}`);
      }
      break;
    case 'DIFF_PAIR':
      lines.push(
        `SIPI_AUDIT DIFF_PAIR\t${sanitizeTabField(req.ruleId)}\t${sanitizeTabField(req.pairName)}\t${f(req.maxSkewMm)}\t${f(req.minEdgeGapMm)}\t${f(req.maxEdgeGapMm)}\t${f(req.minParallelRatio)}\t${f(req.cosAngleMin ?? 0.95)}\t${req.maxUncoupledSpanMm != null ? f(req.maxUncoupledSpanMm) : '-1'}\t${i(req.posViaHeightNm ?? 0)}\t${i(req.negViaHeightNm ?? 0)}`,
      );
      for (const s of req.posSegments) {
        lines.push(`POS_SEG\t${i(s.a.xNm)}\t${i(s.a.yNm)}\t${i(s.b.xNm)}\t${i(s.b.yNm)}\t${i(s.layer)}\t${i(s.widthNm)}\t${i(s.refPlaneId)}`);
      }
      for (const s of req.negSegments) {
        lines.push(`NEG_SEG\t${i(s.a.xNm)}\t${i(s.a.yNm)}\t${i(s.b.xNm)}\t${i(s.b.yNm)}\t${i(s.layer)}\t${i(s.widthNm)}\t${i(s.refPlaneId)}`);
      }
      for (const v of req.posVias ?? []) {
        lines.push(`POS_VIA\t${i(v.center.xNm)}\t${i(v.center.yNm)}\t${v.layers.map(i).join(',')}\t${i(v.heightNm)}`);
      }
      for (const v of req.negVias ?? []) {
        lines.push(`NEG_VIA\t${i(v.center.xNm)}\t${i(v.center.yNm)}\t${v.layers.map(i).join(',')}\t${i(v.heightNm)}`);
      }
      break;
    case 'CRYSTAL_GUARD':
      lines.push(
        `SIPI_AUDIT CRYSTAL_GUARD\t${sanitizeTabField(req.ruleId)}\t${sanitizeTabField(req.crystalRef)}\t${i(req.sensitiveLayer)}\t${f(req.keepoutClearanceMm)}\t${req.requireClosedGuardRing ? 1 : 0}\t${req.guardRingConnectedToGnd ? 1 : 0}\t${f(req.maxGuardViaSpacingMm ?? 2.0)}`,
      );
      for (const pt of req.sensitivePoints) {
        lines.push(`SENS_PT\t${i(pt.xNm)}\t${i(pt.yNm)}`);
      }
      for (const s of req.foreignSegments) {
        lines.push(`FOREIGN_SEG\t${sanitizeTabField(s.id)}\t${sanitizeTabField(s.net)}\t${i(s.layer)}\t${i(s.a.xNm)}\t${i(s.a.yNm)}\t${i(s.b.xNm)}\t${i(s.b.yNm)}\t${i(s.widthNm)}`);
      }
      for (const pt of req.guardRingPoly ?? []) {
        lines.push(`RING_PT\t${i(pt.xNm)}\t${i(pt.yNm)}`);
      }
      for (const pt of req.guardViaPoints ?? []) {
        lines.push(`GUARD_VIA\t${i(pt.xNm)}\t${i(pt.yNm)}`);
      }
      break;
    case 'MISSING_COMP':
      lines.push(`SIPI_AUDIT MISSING_COMP\t${sanitizeTabField(req.ruleId)}`);
      for (const sl of req.slots) {
        lines.push(
          `SLOT\t${sanitizeTabField(sl.slotId)}\t${sanitizeTabField(sl.railNet)}\t${sanitizeTabField(sl.returnNet)}\t${i(sl.anchorPt.xNm)}\t${i(sl.anchorPt.yNm)}\t${f(sl.minValue)}\t${f(sl.maxValue)}\t${f(sl.maxDistanceMm)}`,
        );
      }
      for (const p of req.installed) {
        lines.push(
          `PASSIVE\t${sanitizeTabField(p.refDes)}\t${sanitizeTabField(p.netA)}\t${sanitizeTabField(p.netB)}\t${i(p.center.xNm)}\t${i(p.center.yNm)}\t${p.value != null && Number.isFinite(p.value) ? String(p.value) : 'NaN'}\t${p.dnp ? 1 : 0}\t${Math.max(1, Math.round(p.shareCapacity ?? 1))}`,
        );
      }
      break;
    case 'REF_RETURN':
      lines.push(
        `SIPI_AUDIT REF_RETURN\t${sanitizeTabField(req.ruleId)}\t${f(req.minVoidClearanceMm)}\t${f(req.minPlaneEdgeMm)}\t${f(req.maxReturnViaDistMm)}\t${req.maxViaStubMm != null ? f(req.maxViaStubMm) : '-1'}`,
      );
      if (req.refPlaneBounds) {
        const b = req.refPlaneBounds;
        lines.push(`PLANE\t${i(b.minXNm)}\t${i(b.minYNm)}\t${i(b.maxXNm)}\t${i(b.maxYNm)}`);
      }
      for (const v of req.refPlaneVoids ?? []) {
        lines.push(`VOID\t${i(v.minXNm)}\t${i(v.minYNm)}\t${i(v.maxXNm)}\t${i(v.maxYNm)}`);
      }
      for (const t of req.signalTraces) {
        lines.push(`TRACE\t${sanitizeTabField(t.id)}\t${i(t.layer)}\t${i(t.a.xNm)}\t${i(t.a.yNm)}\t${i(t.b.xNm)}\t${i(t.b.yNm)}\t${i(t.widthNm)}`);
      }
      for (const tr of req.transitions ?? []) {
        lines.push(`TRANS\t${sanitizeTabField(tr.id)}\t${i(tr.center.xNm)}\t${i(tr.center.yNm)}\t${i(tr.fromLayer)}\t${i(tr.toLayer)}\t${tr.viaStubMm != null && Number.isFinite(tr.viaStubMm) ? f(tr.viaStubMm) : 'NaN'}`);
      }
      if (req.gndReturnVias !== undefined && req.gndReturnVias !== null) {
        lines.push('GND_VIA_LIST_KNOWN');
        for (const g of req.gndReturnVias) {
          lines.push(`GND_VIA\t${i(g.xNm)}\t${i(g.yNm)}`);
        }
      }
      break;
    case 'THERMAL_PAD':
      lines.push(
        `SIPI_AUDIT THERMAL_PAD\t${sanitizeTabField(req.ruleId)}\t${i(req.epadBounds.minXNm)}\t${i(req.epadBounds.minYNm)}\t${i(req.epadBounds.maxXNm)}\t${i(req.epadBounds.maxYNm)}\t${Math.max(0, Math.round(req.minInPadVias))}\t${f(req.minDensityPerMm2)}\t${f(req.maxCoverageRadiusMm)}\t${req.requireSolidConnection ? 1 : 0}`,
      );
      for (const v of req.vias) {
        const sFlag = v.solidConnected === true ? '1' : v.solidConnected === false ? '0' : '-1';
        lines.push(`TVIA\t${sanitizeTabField(v.id)}\t${i(v.center.xNm)}\t${i(v.center.yNm)}\t${i(v.drillNm)}\t${sFlag}`);
      }
      break;
  }
  lines.push('END');
  return lines.join('\n');
}

export async function runSiPiAuditWithRustWorker(
  req: SiPiAuditRequest,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<SiPiAuditResponse> {
  const started = Date.now();
  const makeErr = (msg: string): SiPiAuditResponse => ({
    ok: false,
    mode: req.mode,
    status: 'Unknown',
    ruleId: req.ruleId,
    observedLo: null,
    observedHi: null,
    limit: null,
    unit: '',
    witness: msg,
    entityIds: [],
    missing: ['rust_sipi_audit_worker'],
    metrics: {},
    durationMs: Date.now() - started,
    error: msg,
  });
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return makeErr('eda-core-cli binary not found');
  try {
    const payload = serializeSiPiAuditRequest(req);
    const frame = await getSharedWorker(bin).sendFrame(payload, opts.timeoutMs ?? 8000);
    if (!frame.length) return makeErr('empty SIPI_AUDIT response');
    const hdr = frame[0];
    if (hdr.startsWith('ERR ')) return makeErr(hdr.slice(4));
    const cols = hdr.split('\t');
    if (cols[0] !== 'OK_SIPI_AUDIT' || cols.length < 8) {
      return makeErr(`unexpected SIPI_AUDIT header: ${hdr}`);
    }
    const parseOptNum = (s: string): number | null => {
      if (!s || s === 'NaN') return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    const status = (['Pass', 'Fail', 'Unknown', 'Na', 'Waived'].includes(cols[2]) ? cols[2] : 'Unknown') as SiPiAuditVerdict;
    let witness = '';
    const entityIds: string[] = [];
    const missing: string[] = [];
    const metrics: Record<string, string> = {};
    for (let idx = 1; idx < frame.length; idx++) {
      const line = frame[idx];
      const parts = line.split('\t');
      if (parts[0] === 'WITNESS' && parts.length >= 2) witness = parts.slice(1).join('\t');
      else if (parts[0] === 'ENTITY' && parts.length >= 2) entityIds.push(parts.slice(1).join('\t'));
      else if (parts[0] === 'MISSING' && parts.length >= 2) missing.push(parts.slice(1).join('\t'));
      else if (parts[0] === 'METRIC' && parts.length >= 3) metrics[parts[1]] = parts.slice(2).join('\t');
    }
    return {
      ok: true,
      mode: req.mode,
      status,
      ruleId: cols[3],
      observedLo: parseOptNum(cols[4]),
      observedHi: parseOptNum(cols[5]),
      limit: parseOptNum(cols[6]),
      unit: cols[7] ?? '',
      witness,
      entityIds,
      missing,
      metrics,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return makeErr(err instanceof Error ? err.message : String(err));
  }
}
