import { capture } from './pcbCapture.js';
import { requireState, type Scene } from './scene.js';
import {
  passiveArrayPlacementPolicy,
  placementPolicy,
  validateProposalAgainstWorkOrder,
  verifyAndStageAnchorMove,
  type PassiveArrayTicketMeta,
  type Proposal,
  type ProposedMove,
} from './peripheralPolicy.js';
import type { ModuleWorkOrder } from './macroWorkOrder.js';
import { writeCheckedGroup } from './pcbCanvasTx.js';

// This script is invoked by the daemon only. No search, rendering or HTTP payload
// parsing here. Re-check ownership and every displacement against this very canvas.
export async function apply(
  eda: EDA,
  input: {
    target: Scene['target'];
    stamp: string;
    plan: Proposal;
    expires: number;
    toggled?: string[];
    digest: string;
    edited?: true;
    selected?: string[];
    mode?: 'peripheral' | 'passive_array';
    workOrder?: ModuleWorkOrder;
    arrayMeta?: PassiveArrayTicketMeta;
    anchorMove?: ProposedMove;
  },
) {
  const isArrayMode = input.mode === 'passive_array';
  const { scene, stamp } = await capture(eda, {
    target: input.target,
    ignoreSelection: Boolean(input.selected || isArrayMode || input.workOrder),
  });
  requireState(stamp === input.stamp && Date.now() < input.expires, '预览已过期，未写入');

  const digestParts: unknown[] = isArrayMode
    ? [
        stamp,
        input.expires,
        input.plan,
        'passive_array',
        input.workOrder,
        input.arrayMeta,
      ]
    : [
        stamp,
        input.expires,
        input.plan,
        input.toggled,
        ...(input.edited ? [true] : []),
        ...(input.selected ? [input.selected] : []),
        ...(input.workOrder ? [input.workOrder] : []),
        ...(input.anchorMove ? [input.anchorMove] : []),
      ];
  const data = new TextEncoder().encode(JSON.stringify(digestParts));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data));
  requireState(Array.from(digest, n => n.toString(16).padStart(2, '0')).join('') === input.digest,
    '方案摘要不符，未写入');

  const scopedScene: Scene = {
    ...scene,
    ...(input.selected ? { selected: input.selected } : {}),
    ...(input.plan.assembly?.length ? { assembly: input.plan.assembly } : {}),
    ...(input.plan.decoupling?.length ? { decoupling: input.plan.decoupling } : {}),
  };

  if (isArrayMode) {
    requireState(
      input.workOrder &&
        input.arrayMeta &&
        input.arrayMeta.stamp === stamp &&
        input.arrayMeta.geometrySummary?.ok === true,
      '阵列确认票据缺少有效工单或几何验收摘要，未写入',
    );
    const arrayPolicy = passiveArrayPlacementPolicy(
      scopedScene,
      input.workOrder,
      input.arrayMeta.fixedRefs,
    );
    const verified = arrayPolicy.checkProposal(input.plan, {
      minClearanceNm: Math.round((input.arrayMeta.geometrySummary.minClearanceMm ?? 0.3) * 1e6),
    });
    requireState(JSON.stringify(verified) === JSON.stringify(input.plan), '阵列候选授权不匹配');
    return writeCheckedGroup(eda, scene, verified);
  }

  let effectiveScene = scopedScene;
  if (input.anchorMove) {
    requireState(input.workOrder, '主件预落位缺少绑定工单，未写入');
    effectiveScene = verifyAndStageAnchorMove(scopedScene, input.anchorMove, input.workOrder);
  }

  const policy = placementPolicy(effectiveScene, input.toggled, input.workOrder);
  const verified = input.edited ? policy.checkEdits(input.plan.moves) : policy.check(() => input.plan.moves);
  if (input.workOrder) {
    validateProposalAgainstWorkOrder(effectiveScene, verified, input.workOrder);
  }
  requireState(JSON.stringify(verified) === JSON.stringify(input.plan), '候选授权不匹配');
  const txPlan: Proposal = input.anchorMove
    ? { ...verified, moves: [input.anchorMove, ...verified.moves] }
    : verified;
  return writeCheckedGroup(eda, scene, txPlan);
}
