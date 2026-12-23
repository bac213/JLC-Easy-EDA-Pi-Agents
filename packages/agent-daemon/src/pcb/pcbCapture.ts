import { assertCanvas, readScene, requireState, type Scene } from './scene.js';
import { revision } from './pcbCanvasTx.js';

// Only the projection and its binding cross the CLI. Dynamic DOCHEAD is checked by
// readScene separately; the board source is never returned to the daemon or UI.
// Ephemeral UI selection state (`selected`) is intentionally excluded from `stamp`
// so deselecting or inspecting parts in EasyEDA Pro never invalidates a live layout
// proposal — the initial selection is instead bound separately in the write digest.
export async function capture(
  eda: EDA,
  expected?:
    | Scene['target']
    | { launchTab: string }
    | { target?: Scene['target']; ignoreSelection?: boolean; allowMissingOutline?: boolean },
) {
  const opts =
    expected && ('ignoreSelection' in expected || 'allowMissingOutline' in expected)
      ? expected
      : undefined;
  const targetArg = opts ? opts.target : (expected as Scene['target'] | { launchTab: string } | undefined);
  const launched = targetArg && 'launchTab' in targetArg;
  const target = await assertCanvas(eda, launched ? undefined : targetArg);
  if (launched) requireState(target.tab === targetArg.launchTab, '触发预览的 PCB 已切换');
  const original = await revision(eda);
  const scene = await readScene(eda, target, {
    ignoreSelection: opts?.ignoreSelection,
    allowMissingOutline: opts?.allowMissingOutline,
  });
  requireState(original === await revision(eda), '采样期间文档变化，请重新预览');
  const { selected: _selected, ...boardState } = scene;
  const bytes = new TextEncoder().encode(JSON.stringify(boardState) + '\n' + original);
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  const stamp = Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
  await assertCanvas(eda, target);
  return { scene, stamp };
}
