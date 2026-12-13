import { assertCanvas, readScene, requireState, type Scene } from './scene.js';
import { revision } from './pcbCanvasTx.js';

// Only the projection and its binding cross the CLI. Dynamic DOCHEAD is checked by
// readScene separately; the board source is never returned to the daemon or UI.
export async function capture(eda: EDA, expected?: Scene['target'] | { launchTab: string }) {
  const launched = expected && 'launchTab' in expected;
  const target = await assertCanvas(eda, launched ? undefined : expected);
  if (launched) requireState(target.tab === expected.launchTab, '触发预览的 PCB 已切换');
  const original = await revision(eda);
  const scene = await readScene(eda, target);
  requireState(original === await revision(eda), '采样期间文档变化，请重新预览');
  const bytes = new TextEncoder().encode(JSON.stringify(scene) + '\n' + original);
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  const stamp = Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
  await assertCanvas(eda, target);
  return { scene, stamp };
}
