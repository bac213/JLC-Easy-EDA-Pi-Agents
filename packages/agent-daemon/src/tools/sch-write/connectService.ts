import type { EdaBridge } from '../../bridge/edaBridge.js';
import type { ConnectSchematicInput } from './wireNormalize.js';
import { runBatchWiresStage } from './connect/batchWires.js';
import { initConnectContext } from './connect/context.js';
import { prepareFlagTasks, runPendingFlagTasksStage } from './connect/flagTasks.js';
import { runSignalPortsStage } from './connect/portPlacer.js';
import { runPostChecksAndAssembleResult } from './connect/postChecks.js';

export async function connectSchematicNets(
  bridge: EdaBridge,
  input: ConnectSchematicInput,
) {
  const init = await initConnectContext(bridge, input);
  if (!init.ok) {
    return { ok: false, error: init.error };
  }
  const { ctx } = init;

  // 1. Obstacle-aware orthogonal pin-to-pin wires + batch Union-Find + coord-chain sync
  await runBatchWiresStage(ctx);

  // 2a. Normalize flag requests (including Power/GND intercepted from `ports`) and coalesce adjacent runs
  prepareFlagTasks(ctx);

  // 2b. Cross-sheet / inter-block signal NetPorts FIRST so flags see all port label boxes in `usedFlagBoxes`
  await runSignalPortsStage(ctx);

  // 3. Execute all coalesced Power / GND / Net-label flag tasks (boundary-priority ordered)
  await runPendingFlagTasksStage(ctx);

  // 4. Trim truncated trunk tails, run visual/cross-block/dangling/NC/Draft-Judge checks, and assemble result
  return runPostChecksAndAssembleResult(ctx);
}
