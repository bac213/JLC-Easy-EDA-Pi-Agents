import { capture } from './pcbCapture.js';
import { requireState, type Scene } from './scene.js';
import { placementPolicy, type Proposal } from './peripheralPolicy.js';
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
  },
) {
  const { scene, stamp } = await capture(eda, { target: input.target, ignoreSelection: Boolean(input.selected) });
  requireState(stamp === input.stamp && Date.now() < input.expires, '预览已过期，未写入');
  const data = new TextEncoder().encode(
    JSON.stringify([
      stamp,
      input.expires,
      input.plan,
      input.toggled,
      ...(input.edited ? [true] : []),
      ...(input.selected ? [input.selected] : []),
    ]),
  );
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data));
  requireState(Array.from(digest, n => n.toString(16).padStart(2, '0')).join('') === input.digest,
    '方案摘要不符，未写入');
  const scopedScene: Scene = {
    ...scene,
    ...(input.selected ? { selected: input.selected } : {}),
    ...(input.plan.assembly?.length ? { assembly: input.plan.assembly } : {}),
    ...(input.plan.decoupling?.length ? { decoupling: input.plan.decoupling } : {}),
  };
  const policy = placementPolicy(scopedScene, input.toggled);
  const verified = input.edited ? policy.checkEdits(input.plan.moves) : policy.check(() => input.plan.moves);
  requireState(JSON.stringify(verified) === JSON.stringify(input.plan), '候选授权不匹配');
  return writeCheckedGroup(eda, scene, verified);
}
