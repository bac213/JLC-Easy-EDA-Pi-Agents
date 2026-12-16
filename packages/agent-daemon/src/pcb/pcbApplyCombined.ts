import { capture } from './pcbCapture.js';
import { readCopperRules } from './pcbCopperCapture.js';
import { requireState, type Scene } from './scene.js';
import { placementPolicy, type Proposal } from './peripheralPolicy.js';
import { writeCheckedCombinedGroup, type ApprovedCopperStroke } from './pcbCanvasTx.js';

function isValidOctilinearStroke(s: ApprovedCopperStroke): boolean {
  if (!s || typeof s.net !== 'string' || !s.net) return false;
  if (s.layer !== 1 && s.layer !== 2) return false;
  if (!Number.isSafeInteger(s.widthNm) || s.widthNm <= 0) return false;
  const coords = [s.a?.xNm, s.a?.yNm, s.b?.xNm, s.b?.yNm];
  if (!coords.every((n) => Number.isSafeInteger(n))) return false;
  const dx = Math.abs(s.a.xNm - s.b.xNm);
  const dy = Math.abs(s.a.yNm - s.b.yNm);
  return (dx > 0 || dy > 0) && (dx === 0 || dy === 0 || dx === dy);
}

/**
 * M4c combined placement + same-layer copper desktop bundle entry.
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
    expires: number;
    toggled?: string[];
    digest: string;
    edited?: true;
    selected?: string[];
  },
) {
  const { scene, stamp } = await capture(eda, { target: input.target, ignoreSelection: Boolean(input.selected) });
  requireState(stamp === input.stamp && Date.now() < input.expires, '预览已过期，未写入');
  requireState(
    Array.isArray(input.strokes) &&
      input.strokes.length > 0 &&
      input.strokes.length <= 256 &&
      input.strokes.every(isValidOctilinearStroke),
    '补线铜线段无效或超限，未写入',
  );
  const data = new TextEncoder().encode(
    JSON.stringify([
      stamp,
      input.expires,
      input.plan,
      input.strokes,
      input.toggled,
      ...(input.edited ? [true] : []),
      ...(input.selected ? [input.selected] : []),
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
  const policy = placementPolicy(scopedScene, input.toggled);
  const verified = input.edited
    ? policy.checkEdits(input.plan.moves)
    : policy.check(() => input.plan.moves);
  requireState(JSON.stringify(verified) === JSON.stringify(input.plan), '候选授权不匹配');

  const anchor = scopedScene.parts.find((p) => p.id === verified.anchor);
  requireState(anchor && (anchor.layer === 1 || anchor.layer === 2), '主件层别不支持同层补线');
  const strokeNets = [...new Set(input.strokes.map((s) => s.net))];
  const { rules, nets } = await readCopperRules(eda.pcb_Drc, strokeNets);
  const allowedNets = new Set(nets);
  requireState(
    input.strokes.every(
      (s) => s.layer === anchor.layer && s.widthNm === rules.width && allowedNets.has(s.net),
    ),
    '当前画布铜线规则与预览不符，未写入',
  );

  return writeCheckedCombinedGroup(eda, scene, verified, input.strokes);
}
