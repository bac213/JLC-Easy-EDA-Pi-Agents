import { planPeripherals, type Proposal } from './peripheralPlan.js';
import { assertCanvas, readScene, requireState, type Scene } from './scene.js';
import { revision, writeCheckedGroup } from './pcbCanvasTx.js';
export { assertCanvas, readScene } from './scene.js';
export { verifyReadback } from './pcbCanvasTx.js';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
// Single-use capability. No external patch, session lookup, save or implicit retry.
export async function preview(eda: EDA) {
  const canvas = await assertCanvas(eda), original = await revision(eda);
  const base = await readScene(eda, canvas), plan = planPeripherals(base);
  requireState(original === await revision(eda), '采样期间文档变化，请重新预览');
  const stamp = JSON.stringify(base), target = base.target;
  let consumed = false;
  async function confirm() {
    requireState(!consumed && plan.moves.length, '没有可执行的预览，请重新选择');
    consumed = true;
    const live = await readScene(eda, target);
    requireState(JSON.stringify(live) === stamp && same(plan, planPeripherals(live)) &&
      original === await revision(eda), '预览已过期，未写入');
    return writeCheckedGroup(eda, base, plan);
  }
  return { scene: JSON.parse(stamp) as Scene, plan: JSON.parse(JSON.stringify(plan)) as Proposal, confirm };
}
