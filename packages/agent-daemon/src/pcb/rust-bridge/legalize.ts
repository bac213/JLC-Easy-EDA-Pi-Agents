import type { BoundsNm } from '../padBounds.js';
import type { PointNm } from '../peripheralTypes.js';
import { sanitizeTabField } from './wireCodec.js';
import { findEdaCoreBinary, getSharedWorker } from './worker.js';

// ---------------------------------------------------------------------------
// Rotation- & Layer-Aware Hard PCB Legalization (`LEGALIZE ... END` -> `pcb_legalize::project_pcb_layout`)
// ---------------------------------------------------------------------------

export interface RustLegalizePadInput {
  padId: string;
  net: string;
  offsetXNm: number;
  offsetYNm: number;
  isThroughHole?: boolean;
}

export interface RustLegalizeObstacleInput {
  id: string;
  bounds: BoundsNm;
  /** Bitmask: 1=Top, 2=Bottom, 3=Through */
  layerMask: number;
  blocksVia?: boolean;
}

export interface RustLegalizePartInput {
  id: string;
  proposedOrigin: PointNm;
  /** Discrete C_4 x Z_2 pose token `0..7` (`k + 4*b`) */
  proposedPose: number;
  /** Bitmask of statically legal poses (`bit z` allows pose `z`) */
  legalPoseMask: number;
  locked?: boolean;
  isThroughHole?: boolean;
  localCourtyard: BoundsNm;
  pads: RustLegalizePadInput[];
  allowBottomFlip?: boolean;
  targetPadId?: string;
  targetAnchorPt?: PointNm;
  /** 1=Top, 2=Bottom, 0=none */
  targetAnchorLayer?: number;
  maxTargetReachNm?: number;
}

export interface RustLegalizeRequestInput {
  usable: BoundsNm;
  /** Optional exact board outer polygon vertices in nm (for chamfered / rounded / irregular outlines). */
  outerPolygon?: PointNm[];
  /** Optional interior board cutouts / holes in nm. */
  holes?: PointNm[][];
  edgeClearanceNm: number;
  partClearanceNm: number;
  gridNm: number;
  gridOrigin?: PointNm;
  viaRadiusNm?: number;
  viaClearanceNm?: number;
  searchRadiusNm?: number;
  maxCandidatesPerPart?: number;
  maxTotalChecks?: number;
  obstacles: RustLegalizeObstacleInput[];
  parts: RustLegalizePartInput[];
}

export interface RustLegalizedPoseOutput {
  id: string;
  origin: PointNm;
  pose: number;
  worldCourtyard: BoundsNm;
  layerMask: number;
  viaWitness?: PointNm;
}

export interface RustLegalizeResultOutput {
  status: 'feasible' | 'no_legal' | 'budget_exceeded' | 'unsupported';
  checksUsed: number;
  placements: RustLegalizedPoseOutput[];
  violations: string[];
  durationMs: number;
}

/**
 * Run pure safe-Rust `pcb_legalize::project_pcb_layout` via the persistent `eda-core-cli` worker.
 * Returns `null` when the Rust binary is unavailable (caller may fall back to TS verifier/legalizer).
 */
export async function legalizePcbLayoutWithRustWorker(
  req: RustLegalizeRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<RustLegalizeResultOutput | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const gox = req.gridOrigin?.xNm ?? 0;
  const goy = req.gridOrigin?.yNm ?? 0;
  const lines: string[] = [
    `LEGALIZE ${Math.round(req.edgeClearanceNm)} ${Math.round(req.partClearanceNm)} ${Math.round(req.gridNm)} ` +
      `${Math.round(gox)} ${Math.round(goy)} ${Math.round(req.viaRadiusNm ?? 225_000)} ${Math.round(req.viaClearanceNm ?? 150_000)} ` +
      `${Math.round(req.searchRadiusNm ?? 6_000_000)} ${Math.round(req.maxCandidatesPerPart ?? 512)} ${Math.round(req.maxTotalChecks ?? 40_000)}`,
    `USABLE ${Math.round(req.usable.minXNm)} ${Math.round(req.usable.minYNm)} ${Math.round(req.usable.maxXNm)} ${Math.round(req.usable.maxYNm)}`,
  ];
  if (req.outerPolygon && req.outerPolygon.length >= 3) {
    const validOuter = req.outerPolygon.every((pt) => Number.isFinite(pt.xNm) && Number.isFinite(pt.yNm));
    if (validOuter) {
      const coords = req.outerPolygon
        .flatMap((pt) => [String(Math.round(pt.xNm)), String(Math.round(pt.yNm))])
        .join('\t');
      lines.push(`BPOLY\t${coords}`);
    }
  }
  for (const hole of req.holes ?? []) {
    if (hole.length >= 3 && hole.every((pt) => Number.isFinite(pt.xNm) && Number.isFinite(pt.yNm))) {
      const coords = hole
        .flatMap((pt) => [String(Math.round(pt.xNm)), String(Math.round(pt.yNm))])
        .join('\t');
      lines.push(`BHOLE\t${coords}`);
    }
  }
  for (const o of req.obstacles) {
    lines.push(
      `LOBS\t${sanitizeTabField(o.id)}\t${Math.round(o.bounds.minXNm)}\t${Math.round(o.bounds.minYNm)}\t` +
        `${Math.round(o.bounds.maxXNm)}\t${Math.round(o.bounds.maxYNm)}\t${o.layerMask}\t${o.blocksVia ? 1 : 0}`,
    );
  }
  for (const p of req.parts) {
    lines.push(
      `LPART\t${sanitizeTabField(p.id)}\t${Math.round(p.proposedOrigin.xNm)}\t${Math.round(p.proposedOrigin.yNm)}\t` +
        `${p.proposedPose & 7}\t${p.legalPoseMask & 0xff}\t${p.locked ? 1 : 0}\t${p.isThroughHole ? 1 : 0}\t` +
        `${Math.round(p.localCourtyard.minXNm)}\t${Math.round(p.localCourtyard.minYNm)}\t` +
        `${Math.round(p.localCourtyard.maxXNm)}\t${Math.round(p.localCourtyard.maxYNm)}\t` +
        `${p.allowBottomFlip ? 1 : 0}\t${sanitizeTabField(p.targetPadId || '-')}\t` +
        `${p.targetAnchorPt ? Math.round(p.targetAnchorPt.xNm) : '-'}\t` +
        `${p.targetAnchorPt ? Math.round(p.targetAnchorPt.yNm) : '-'}\t` +
        `${p.targetAnchorLayer ?? 0}\t${p.maxTargetReachNm !== undefined ? Math.round(p.maxTargetReachNm) : '-'}`,
    );
    for (const pad of p.pads) {
      lines.push(
        `LPAD\t${sanitizeTabField(p.id)}\t${sanitizeTabField(pad.padId)}\t${sanitizeTabField(pad.net)}\t` +
          `${Math.round(pad.offsetXNm)}\t${Math.round(pad.offsetYNm)}\t${pad.isThroughHole ? 1 : 0}`,
      );
    }
  }
  lines.push('END');

  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 10_000);
  if (!frame.length) throw new Error('Empty LEGALIZE response from eda-core');
  const header = frame[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_LEGALIZE ')) throw new Error(`Unexpected LEGALIZE header: ${header}`);
  const hParts = header.slice('OK_LEGALIZE '.length).trim().split(/\s+/);
  const rawSt = hParts[0];
  const status: RustLegalizeResultOutput['status'] =
    rawSt === 'feasible' || rawSt === 'no_legal' || rawSt === 'budget_exceeded' ? rawSt : 'unsupported';
  const checksUsed = Number(hParts[1] ?? 0);

  const placements: RustLegalizedPoseOutput[] = [];
  const violations: string[] = [];
  for (let i = 1; i < frame.length; i++) {
    const line = frame[i];
    if (line.startsWith('LPOSE\t')) {
      const c = line.split('\t');
      if (c.length < 10) continue;
      const vx = c[10]?.trim();
      const vy = c[11]?.trim();
      placements.push({
        id: c[1],
        origin: { xNm: Number(c[2]), yNm: Number(c[3]) },
        pose: Number(c[4]),
        worldCourtyard: {
          minXNm: Number(c[5]),
          minYNm: Number(c[6]),
          maxXNm: Number(c[7]),
          maxYNm: Number(c[8]),
        },
        layerMask: Number(c[9]),
        ...(vx && vy ? { viaWitness: { xNm: Number(vx), yNm: Number(vy) } } : {}),
      });
    } else if (line.startsWith('LVIOL\t')) {
      violations.push(line.slice('LVIOL\t'.length));
    }
  }
  return {
    status,
    checksUsed,
    placements,
    violations,
    durationMs: Date.now() - started,
  };
}
