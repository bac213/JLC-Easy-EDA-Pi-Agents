import { capture } from './pcbCapture.js';
import { readCopperRules } from './pcbCopperCapture.js';
import { requireState, type Scene } from './scene.js';
import {
  placementPolicy,
  validateProposalAgainstWorkOrder,
  verifyAndStageAnchorMove,
  type Proposal,
  type ProposedMove,
} from './peripheralPolicy.js';
import type { ModuleWorkOrder } from './macroWorkOrder.js';
import { writeCheckedCombinedGroup, type ApprovedCopperStroke, type ApprovedVia } from './pcbCanvasTx.js';

function isValidCopperLayer(layer: number): boolean {
  return layer === 1 || layer === 2 || (Number.isInteger(layer) && layer >= 15 && layer <= 44);
}

function isValidOctilinearStroke(s: ApprovedCopperStroke): boolean {
  if (!s || typeof s.net !== 'string' || !s.net) return false;
  if (!isValidCopperLayer(s.layer)) return false;
  if (!Number.isSafeInteger(s.widthNm) || s.widthNm <= 0) return false;
  const coords = [s.a?.xNm, s.a?.yNm, s.b?.xNm, s.b?.yNm];
  if (!coords.every((n) => Number.isSafeInteger(n))) return false;
  const dx = Math.abs(s.a.xNm - s.b.xNm);
  const dy = Math.abs(s.a.yNm - s.b.yNm);
  return (dx > 0 || dy > 0) && (dx === 0 || dy === 0 || dx === dy);
}

function isValidVia(v: ApprovedVia): boolean {
  if (!v || typeof v.net !== 'string' || !v.net) return false;
  if (![v.xNm, v.yNm, v.holeNm, v.diameterNm].every((n) => Number.isSafeInteger(n))) return false;
  return v.holeNm >= 100_000 && v.diameterNm > v.holeNm && v.diameterNm <= 3_000_000;
}

/**
 * M4c/M2 combined placement + multi-layer copper + optional via desktop bundle entry.
 * Invoked by the daemon only; re-verifies SHA-256 digest, placement policy,
 * native DRC track rules, and atomic single-group readback before returning.
 */
export async function applyCombined(
  eda: EDA,
  input: {
    target: Scene['target'];
    stamp: string;
    plan: Proposal;
    strokes: ApprovedCopperStroke[];
    vias?: ApprovedVia[];
    expires: number;
    toggled?: string[];
    digest: string;
    edited?: true;
    selected?: string[];
    workOrder?: ModuleWorkOrder;
    anchorMove?: ProposedMove;
  },
) {
  const { scene, stamp } = await capture(eda, {
    target: input.target,
    ignoreSelection: Boolean(input.selected || input.workOrder),
  });
  requireState(stamp === input.stamp && Date.now() < input.expires, '预览已过期，未写入');
  const vias = Array.isArray(input.vias) ? input.vias : [];
  requireState(
    Array.isArray(input.strokes) &&
      input.strokes.length > 0 &&
      input.strokes.length <= 512 &&
      input.strokes.every(isValidOctilinearStroke),
    '补线铜线段无效或超限，未写入',
  );
  requireState(
    vias.length <= 128 && vias.every(isValidVia),
    '换层过孔规格无效或超限，未写入',
  );
  const data = new TextEncoder().encode(
    JSON.stringify([
      stamp,
      input.expires,
      input.plan,
      input.strokes,
      ...(vias.length ? [vias] : []),
      input.toggled,
      ...(input.edited ? [true] : []),
      ...(input.selected ? [input.selected] : []),
      ...(input.workOrder ? [input.workOrder] : []),
      ...(input.anchorMove ? [input.anchorMove] : []),
    ]),
  );
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data));
  requireState(
    Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('') === input.digest,
    '组合方案摘要不符，未写入',
  );
  const scopedScene: Scene = {
    ...scene,
    ...(input.selected ? { selected: input.selected } : {}),
    ...(input.plan.assembly?.length ? { assembly: input.plan.assembly } : {}),
    ...(input.plan.decoupling?.length ? { decoupling: input.plan.decoupling } : {}),
  };
  let effectiveScene = scopedScene;
  if (input.anchorMove) {
    requireState(input.workOrder, '组合写入主件预落位缺少绑定工单，未写入');
    effectiveScene = verifyAndStageAnchorMove(scopedScene, input.anchorMove, input.workOrder);
  }
  const policy = placementPolicy(effectiveScene, input.toggled, input.workOrder);
  const verified = input.edited
    ? policy.checkEdits(input.plan.moves)
    : policy.check(() => input.plan.moves);
  if (input.workOrder) {
    validateProposalAgainstWorkOrder(effectiveScene, verified, input.workOrder);
  }
  requireState(JSON.stringify(verified) === JSON.stringify(input.plan), '候选授权不匹配');

  const anchor = effectiveScene.parts.find((p) => p.id === verified.anchor);
  requireState(anchor && (anchor.layer === 1 || anchor.layer === 2), '主件层别不支持局部补线');
  const signalLayerSet = new Set(
    effectiveScene.copperLayers?.length
      ? effectiveScene.copperLayers.filter((l) => l.signal).map((l) => l.id)
      : [1, 2],
  );
  const strokeNets = [...new Set([...input.strokes.map((s) => s.net), ...vias.map((v) => v.net)])];
  const { rules, nets } = await readCopperRules(eda.pcb_Drc, strokeNets);
  const allowedNets = new Set(nets);
  requireState(
    input.strokes.every(
      (s) =>
        (vias.length ? signalLayerSet.has(s.layer) : s.layer === anchor.layer || signalLayerSet.has(s.layer)) &&
        s.widthNm === rules.width &&
        allowedNets.has(s.net),
    ) && vias.every((v) => allowedNets.has(v.net)),
    '当前画布铜线规则与预览不符，未写入',
  );

  const txPlan: Proposal = input.anchorMove
    ? { ...verified, moves: [input.anchorMove, ...verified.moves] }
    : verified;
  return writeCheckedCombinedGroup(eda, scene, txPlan, input.strokes, vias);
}
