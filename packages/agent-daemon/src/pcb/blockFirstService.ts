/**
 * Clean Block-First Level 3 + Library 5 Executable Tool RAG Service.
 *
 * Unifies:
 * - Stage 1: Board-free non-rectangular `ModuleBlock` synthesis & persistence (`.eda-agent/pcb-blocks/*.json`)
 * - Stage 2: Exact sub-rect Tetris Macro packing (`packNonRectModuleBlocks`) + atomic `PcbPatch` commit
 * - Stage 3: Library 5 built-in solvers (waking up Rust `ROUTE3D`, `BUS_PLAN`, `TUNE_SINGLE`,
 *            `TUNE_DIFF`, `TUNE_BUS`, `BUS_DIAG`, plus `pour.gnd_plane` and `silk.auto_designators`)
 *            + isolated Worker/VM sandbox script execution & verified persistence
 * - Unified `PcbPatch` validation, atomic canvas commit, undo stack, v4.1 native ops, and 3-strike breaker
 */
export type { StagedPcbPatchRecord } from './block-first/recipes.js';
export { BUILTIN_PCB_TOOLS, OPEN_OR_SWITCH_PCB_CLI_SCRIPT } from './block-first/recipes.js';
export { planIncrementalNetConnections } from './block-first/patchBuilders.js';
export { createBlockFirstService } from './block-first/service.js';
export type { BlockFirstService } from './block-first/service.js';
