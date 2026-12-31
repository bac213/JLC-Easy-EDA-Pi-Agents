import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getPcbToolLibraryStore,
  type PcbToolKind,
  type PcbToolLibraryStore,
  type SearchPcbToolsInput,
  type UpsertScriptToolInput,
} from '../../tools/toolLibraryStore.js';
import {
  packNonRectModuleBlocksWithMacroPrior,
  type BlockMacroPackOptions,
  type BlockMacroPackResult,
} from '../blockMacroPacker.js';
import {
  applyNudgesToModuleBlock,
  buildBlockFromSandboxDraft,
  flipBlockSmdToLayer,
  inferBlockStrategy,
  runBlockPreviewRoute,
  scoreAndAutoPolishModuleBlock,
  synthesizeCircularArrayBlock,
  synthesizeEdgeConnectorBankBlock,
  synthesizeIcStarMicroBlock,
  synthesizePassiveArrayBlock,
  synthesizePowerLoopBlock,
  type BlockPartNudge,
} from '../blockSynthesizer.js';
import {
  renderLocalBlockColorPng,
  renderMacroPackColorPng,
  renderRegionReworkPng,
  type ColorBlockRenderResult,
} from '../blockVisualRenderer.js';
import {
  buildJointReroutePatchFromScene,
  buildRegionReworkPatchFromScene,
  runCongestionProbeOnScene,
  transformBodyToPose,
} from '../regionRework.js';
import { analyzeNetBottleneck } from '../bottleneckAnalyzer.js';
import { readPcbBrief, readPcbConstraints } from '../briefStore.js';
import { isGndNetName, resolveNetRoutingRule } from '../localStageService.js';
import { evaluateProposalWithMicroJudge } from '../microLayoutPlacer.js';
import {
  transformBlockVariant,
  translateRectMm,
  type BlockRectMm,
  type CardinalSide,
  type ModuleBlock,
} from '../moduleBlock.js';
import {
  normalizeRefKey,
  validatePcbPatchOffline,
  type PcbPatch,
} from '../pcbPatch.js';
import { auditCliScriptSource, type PcbPatchService } from '../pcbPatchService.js';
import {
  executePcbSandboxScript,
  staticAuditSandboxScript,
} from '../pcbToolSandbox.js';
import {
  buildAddViasPatchFromScene,
  buildGlossTracksPatchFromScene,
  buildNudgeViaOffPadPatchFromScene,
  buildRipupNetsPatchFromScene,
  buildStitchGndViasPatchFromScene,
  type StitchRatlineHint,
} from '../pcbTrackMicroOps.js';
import {
  diagnoseBusWindowWithRustWorker,
  runBusPlanRust,
  runTuneBusRust,
  tuneDiffPairWithRustWorker,
  tuneSingleWithRustWorker,
  type BusLaneInput,
  type BusPlanRequestInput,
  type TuneBusRequestInput,
  type TuneDiffRequestInput,
  type TuneSingleRequestInput,
} from '../rustCoreBridge.js';
import { resolveDefaultRoutingLayers, type Scene, type SceneTrack } from '../scene.js';
import {
  attachPreviewRouteToVariant,
  buildGndPlanePourPatch,
  buildRoute3DPatchFromScene,
  buildViaResizePatchFromScene,
  computeSceneStamp,
  parseNumericMap,
  planIncrementalNetConnections,
  r4,
  summarizeBlock,
} from './patchBuilders.js';
import { buildAutoDesignatorsSilkPatch } from '../silk/autoDesignators.js';
import { buildAutoAnnotationsSilkPatch } from '../silk/autoAnnotations.js';
import { compileSvgToSilkPatch } from '../silk/svgToSilk.js';
import { renderSilkscreenPreviewPng } from '../silk/silkVisualRenderer.js';
import { buildPlanarCoilPatchFromScene } from '../coilGenerator.js';
import type {
  PcbDesignatorMoveOp,
  PcbSilkFillAddOp,
  PcbSilkLayerId,
  PcbSilkObjectAddOp,
  PcbSilkPolylineAddOp,
  PcbSilkTextAddOp,
  PcbSilkTextModifyOp,
} from '../pcbPatch.js';
import {
  BUILTIN_PCB_TOOLS,
  DEFAULT_CLEARANCE_MM,
  MAX_STAGED_HISTORY,
  OPEN_OR_SWITCH_PCB_CLI_SCRIPT,
  PCB_BLOCKS_DIR_REL,
  PCB_STAGED_DIR_REL,
  assertCleanRustNumber,
  assertNoControlChars,
  assertValidBlockId,
  assertValidStagedId,
  type StagedPcbPatchRecord,
} from './recipes.js';

const MAX_SEMANTIC_DIFF_REFS = 24;

export interface PcbSemanticDiff {
  moved_refs: string[];
  moved_refs_total?: number;
  added_tracks: number;
  deleted_tracks: number;
  added_vias: number;
  deleted_vias: number;
  modified_vias?: number;
  added_pours?: number;
  deleted_pours?: number;
  silk_ops?: number;
  rebuild_copper?: boolean;
  unrouted_non_gnd?: {
    before: number;
    after: number;
    delta: number;
  };
  summary: string;
}

/**
 * Compact post-action semantic change summary (arXiv:2612.13801 §3.6 Computer Use feedback).
 * Computed strictly in memory from the before-scene and applied `PcbPatch` with ZERO extra live fetches.
 */
export function buildPatchSemanticDiff(scene: Scene, patch: PcbPatch): PcbSemanticDiff {
  const seenMoved = new Set<string>();
  const allMovedRefs: string[] = [];
  for (const m of patch.moveParts ?? []) {
    const key = normalizeRefKey(m.ref);
    if (!key || seenMoved.has(key)) continue;
    seenMoved.add(key);
    allMovedRefs.push(m.ref);
  }
  const movedRefs = allMovedRefs.slice(0, MAX_SEMANTIC_DIFF_REFS);
  const movedRefsTotal = allMovedRefs.length > MAX_SEMANTIC_DIFF_REFS ? allMovedRefs.length : undefined;

  const addedTracks = (patch.addTracks ?? []).reduce(
    (sum, t) => sum + Math.max(0, t.pointsMm.length - 1),
    0,
  );
  const deletedTracks = (patch.deleteTrackIds ?? []).length;
  const addedVias = (patch.addVias ?? []).length;
  const deletedVias = (patch.deleteViaIds ?? []).length;
  const modifiedVias = (patch.modifyVias ?? []).length;
  const addedPours = (patch.addPours ?? []).length;
  const deletedPours = (patch.deletePourIds ?? []).length;
  const silkOps =
    (patch.moveDesignators?.length ?? 0) +
    (patch.addSilkTexts?.length ?? 0) +
    (patch.modifySilkTexts?.length ?? 0) +
    (patch.deleteSilkTextIds?.length ?? 0) +
    (patch.addSilkPolylines?.length ?? 0) +
    (patch.deleteSilkPolylineIds?.length ?? 0) +
    (patch.addSilkFills?.length ?? 0) +
    (patch.deleteSilkFillIds?.length ?? 0) +
    (patch.addSilkObjects?.length ?? 0) +
    (patch.deleteSilkObjectIds?.length ?? 0);

  let unroutedNonGnd: PcbSemanticDiff['unrouted_non_gnd'];
  const affectsCopper =
    allMovedRefs.length > 0 ||
    addedTracks > 0 ||
    deletedTracks > 0 ||
    addedVias > 0 ||
    deletedVias > 0;

  if (affectsCopper && Array.isArray(scene?.parts) && scene.parts.length > 0 && scene.board) {
    try {
      const padCountByNet = new Map<string, number>();
      for (const part of scene.parts) {
        const inBoardDnp =
          part.addIntoBom === false &&
          part.pins.length > 0 &&
          part.bounds.maxXNm > scene.board.minXNm &&
          part.bounds.minXNm < scene.board.maxXNm &&
          part.bounds.maxYNm > scene.board.minYNm &&
          part.bounds.minYNm < scene.board.maxYNm;
        if (part.addIntoBom === false && !inBoardDnp) continue;
        for (const pin of part.pins) {
          const net = (pin.net ?? '').trim();
          if (!net || isGndNetName(net)) continue;
          padCountByNet.set(net, (padCountByNet.get(net) ?? 0) + 1);
        }
      }
      const allNonGndNets = [...padCountByNet.entries()]
        .filter(([, cnt]) => cnt >= 2)
        .map(([n]) => n);

      if (allNonGndNets.length > 0) {
        const allNonGndSet = new Set(allNonGndNets);
        const delTrackSet = new Set(patch.deleteTrackIds ?? []);
        const delViaSet = new Set(patch.deleteViaIds ?? []);
        const moveByKey = new Map(
          (patch.moveParts ?? []).map((m) => [normalizeRefKey(m.ref), m]),
        );

        const touchedNonGndSet = new Set<string>();
        const addTouchedNet = (net?: string) => {
          const n = (net ?? '').trim();
          if (n && allNonGndSet.has(n)) touchedNonGndSet.add(n);
        };
        for (const part of scene.parts) {
          if (!moveByKey.has(normalizeRefKey(part.ref))) continue;
          for (const pin of part.pins) addTouchedNet(pin.net);
        }
        for (const tr of patch.addTracks ?? []) addTouchedNet(tr.net);
        for (const tr of scene.tracks ?? []) {
          if (delTrackSet.has(tr.id)) addTouchedNet(tr.net);
        }
        for (const v of patch.addVias ?? []) addTouchedNet(v.net);
        for (const o of scene.obstacles ?? []) {
          if (o.type === 'Via' && delViaSet.has(o.id)) addTouchedNet(o.net);
        }

        const effectiveLayers = resolveDefaultRoutingLayers(scene);
        const planOpts = {
          effectiveLayers,
          defaultWidthMm: 0.15,
          defaultClearanceMm: 0.15,
          usePowerSmartDefault: false,
          incremental: true,
        };
        const nonGndTrackCount = (scene.tracks ?? []).filter(
          (tr) => tr.net && allNonGndSet.has(tr.net),
        ).length;
        const scopeNets =
          nonGndTrackCount <= 1_500 ? allNonGndNets : [...touchedNonGndSet];

        if (scopeNets.length > 0) {
          const beforePlan = planIncrementalNetConnections(scene, scopeNets, planOpts);
          const beforeCount = beforePlan.connections.length;

          if (touchedNonGndSet.size === 0) {
            unroutedNonGnd = { before: beforeCount, after: beforeCount, delta: 0 };
          } else {
            const touchedNets = [...touchedNonGndSet];
            const beforeTouchedCount =
              scopeNets.length === touchedNets.length
                ? beforeCount
                : beforePlan.connections.filter((c) => touchedNonGndSet.has(c.net)).length;

            const afterParts =
              moveByKey.size > 0
                ? scene.parts.map((p) => {
                    const op = moveByKey.get(normalizeRefKey(p.ref));
                    return op ? transformBodyToPose(p, op) : p;
                  })
                : scene.parts;

            const addedSceneTracks: SceneTrack[] = [];
            let segSeq = 0;
            for (const tr of patch.addTracks ?? []) {
              const widthNm = Math.max(50_000, Math.round(tr.widthMm * 1e6));
              for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
                const p0 = tr.pointsMm[i];
                const p1 = tr.pointsMm[i + 1];
                addedSceneTracks.push({
                  id: `__sd_tr_${++segSeq}`,
                  net: tr.net,
                  layer: tr.layer,
                  widthNm,
                  a: { xNm: Math.round(p0[0] * 1e6), yNm: Math.round(p0[1] * 1e6) },
                  b: { xNm: Math.round(p1[0] * 1e6), yNm: Math.round(p1[1] * 1e6) },
                });
              }
            }
            const afterTracks: SceneTrack[] = [
              ...(scene.tracks ?? []).filter((tr) => !delTrackSet.has(tr.id)),
              ...addedSceneTracks,
            ];

            const addedViaObstacles: Scene['obstacles'] = (patch.addVias ?? []).map((v, idx) => {
              const cx = Math.round(v.xMm * 1e6);
              const cy = Math.round(v.yMm * 1e6);
              const r = Math.max(150_000, Math.round(v.diameterMm * 0.5e6));
              return {
                id: `__sd_via_${idx + 1}`,
                type: 'Via',
                net: v.net,
                layer: 12,
                bounds: { minXNm: cx - r, minYNm: cy - r, maxXNm: cx + r, maxYNm: cy + r },
              };
            });
            const afterObstacles: Scene['obstacles'] = [
              ...(scene.obstacles ?? []).filter(
                (o) => !delTrackSet.has(o.id) && !delViaSet.has(o.id),
              ),
              ...addedViaObstacles,
            ];

            const afterScene: Scene = {
              ...scene,
              parts: afterParts,
              tracks: afterTracks,
              obstacles: afterObstacles,
            };
            const afterTouchedCount = planIncrementalNetConnections(
              afterScene,
              touchedNets,
              planOpts,
            ).connections.length;
            const afterCount = Math.max(0, beforeCount - beforeTouchedCount + afterTouchedCount);
            unroutedNonGnd = {
              before: beforeCount,
              after: afterCount,
              delta: afterCount - beforeCount,
            };
          }
        }
      }
    } catch {
      // Best-effort connectivity delta: never fail a committed write receipt
      unroutedNonGnd = undefined;
    }
  }

  const parts: string[] = [];
  if (allMovedRefs.length > 0) {
    const sample = movedRefs.slice(0, 4).join(',');
    parts.push(
      allMovedRefs.length <= 4
        ? `moved ${allMovedRefs.length} (${sample})`
        : `moved ${allMovedRefs.length} (${sample},...)`,
    );
  }
  if (addedTracks > 0 || deletedTracks > 0) {
    const tParts: string[] = [];
    if (addedTracks > 0) tParts.push(`+${addedTracks}`);
    if (deletedTracks > 0) tParts.push(`-${deletedTracks}`);
    parts.push(`tracks ${tParts.join('/')}`);
  }
  if (addedVias > 0 || deletedVias > 0 || modifiedVias > 0) {
    const vParts: string[] = [];
    if (addedVias > 0) vParts.push(`+${addedVias}`);
    if (deletedVias > 0) vParts.push(`-${deletedVias}`);
    if (modifiedVias > 0) vParts.push(`~${modifiedVias}`);
    parts.push(`vias ${vParts.join('/')}`);
  }
  if (addedPours > 0 || deletedPours > 0) {
    const pParts: string[] = [];
    if (addedPours > 0) pParts.push(`+${addedPours}`);
    if (deletedPours > 0) pParts.push(`-${deletedPours}`);
    parts.push(`pours ${pParts.join('/')}`);
  }
  if (silkOps > 0) parts.push(`silk ${silkOps}`);
  if (patch.rebuildCopper) parts.push('rebuild_copper');
  let summary = parts.length > 0 ? parts.join(', ') : 'no changes';
  if (unroutedNonGnd) {
    const d = unroutedNonGnd.delta;
    const dStr = d > 0 ? `+${d}` : String(d);
    summary += `; unrouted_non_gnd ${unroutedNonGnd.before}->${unroutedNonGnd.after} (${dStr})`;
  }

  return {
    moved_refs: movedRefs,
    ...(movedRefsTotal !== undefined ? { moved_refs_total: movedRefsTotal } : {}),
    added_tracks: addedTracks,
    deleted_tracks: deletedTracks,
    added_vias: addedVias,
    deleted_vias: deletedVias,
    ...(modifiedVias > 0 ? { modified_vias: modifiedVias } : {}),
    ...(addedPours > 0 ? { added_pours: addedPours } : {}),
    ...(deletedPours > 0 ? { deleted_pours: deletedPours } : {}),
    ...(silkOps > 0 ? { silk_ops: silkOps } : {}),
    ...(patch.rebuildCopper ? { rebuild_copper: true } : {}),
    ...(unroutedNonGnd ? { unrouted_non_gnd: unroutedNonGnd } : {}),
    summary,
  };
}

function normalizeIdMapKey(id: string): string {
  return process.platform === 'win32' ? id.toLowerCase() : id;
}

function normalizeWsKey(workspaceDir?: string): string {
  const raw = (workspaceDir ?? '').trim();
  if (!raw) return 'default';
  const abs = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function safeBlockFilePath(workspaceDir: string, blockId: string): string {
  const clean = assertValidBlockId(blockId);
  const dir = path.resolve(workspaceDir, PCB_BLOCKS_DIR_REL);
  const full = path.resolve(dir, `${clean}.json`);
  const rel = path.relative(dir, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`block_id 路径越界：${clean}`);
  }
  return full;
}

function projectNetMetaFromBrief(workspaceDir?: string): Record<
  string,
  { signal_class?: string; priority?: 'critical' | 'high' | 'normal' | 'low' }
> {
  if (!workspaceDir) return {};
  const brief = readPcbBrief(workspaceDir);
  if (!brief) return {};
  const out: Record<
    string,
    { signal_class?: string; priority?: 'critical' | 'high' | 'normal' | 'low' }
  > = {};
  for (const n of brief.nets ?? []) {
    out[n.name] = { signal_class: n.signal_class, priority: n.priority };
  }
  return out;
}

export function createBlockFirstService(args: {
  patchService: PcbPatchService;
  toolStore?: PcbToolLibraryStore;
}) {
  const toolStore = args.toolStore ?? getPcbToolLibraryStore();
  toolStore.registerBuiltins(BUILTIN_PCB_TOOLS);

  const memoryBlocks = new Map<string, Map<string, ModuleBlock>>();
  const memoryStaged = new Map<string, Map<string, StagedPcbPatchRecord>>();

  function safeStagedFilePath(workspaceDir: string, stagedId: string): string {
    const clean = assertValidStagedId(stagedId);
    const dir = path.resolve(workspaceDir, PCB_STAGED_DIR_REL);
    const full = path.resolve(dir, `${clean}.json`);
    const rel = path.relative(dir, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`staged_id 路径越界：${clean}`);
    }
    return full;
  }

  function saveStagedPatch(
    workspaceDir: string | undefined,
    record: Omit<StagedPcbPatchRecord, 'staged_id' | 'created_at' | 'status'> & { staged_id?: string },
  ): StagedPcbPatchRecord {
    const stagedId = assertValidStagedId(
      record.staged_id ??
        `stg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    );
    const fullRecord: StagedPcbPatchRecord = {
      staged_id: stagedId,
      created_at: new Date().toISOString(),
      status: 'pending_review',
      source: record.source,
      label: record.label,
      ...(record.scene_stamp ? { scene_stamp: record.scene_stamp } : {}),
      validation_ok: record.validation_ok,
      validation_errors: record.validation_errors,
      patch_summary: record.patch_summary,
      patch: record.patch,
      ...(record.placed_blocks ? { placed_blocks: record.placed_blocks } : {}),
      ...(record.macro_prior ? { macro_prior: record.macro_prior } : {}),
    };
    const wsKey = normalizeWsKey(workspaceDir);
    const map = memoryStaged.get(wsKey) ?? new Map<string, StagedPcbPatchRecord>();

    // Supersede earlier pending records from the same source so stale drafts never pile up
    for (const [mk, prev] of map.entries()) {
      if (prev.status === 'pending_review' && prev.source === record.source && mk !== normalizeIdMapKey(stagedId)) {
        const sup: StagedPcbPatchRecord = { ...prev, status: 'superseded' };
        map.set(mk, sup);
        if (workspaceDir) {
          try {
            fs.writeFileSync(safeStagedFilePath(workspaceDir, prev.staged_id), JSON.stringify(sup, null, 2), 'utf8');
          } catch { /* ignore */ }
        }
      }
    }

    if (workspaceDir) {
      const fullPath = safeStagedFilePath(workspaceDir, stagedId);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify(fullRecord, null, 2), 'utf8');
      // Prune oldest files beyond MAX_STAGED_HISTORY
      try {
        const dir = path.resolve(workspaceDir, PCB_STAGED_DIR_REL);
        const files = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.json'))
          .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(dir, e.name)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        for (const stale of files.slice(MAX_STAGED_HISTORY)) {
          fs.rmSync(path.join(dir, stale.name), { force: true });
        }
      } catch { /* ignore */ }
    }
    map.set(normalizeIdMapKey(stagedId), fullRecord);
    memoryStaged.set(wsKey, map);
    return fullRecord;
  }

  function loadStagedPatch(workspaceDir: string | undefined, stagedId: string): StagedPcbPatchRecord | null {
    const clean = assertValidStagedId(stagedId);
    const wsKey = normalizeWsKey(workspaceDir);
    if (workspaceDir) {
      const fullPath = safeStagedFilePath(workspaceDir, clean);
      if (fs.existsSync(fullPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as StagedPcbPatchRecord;
          if (parsed?.staged_id && parsed.patch) return parsed;
        } catch {
          /* ignore corrupted */
        }
      }
    }
    return memoryStaged.get(wsKey)?.get(normalizeIdMapKey(clean)) ?? null;
  }

  function listStagedPatches(workspaceDir?: string): Array<Omit<StagedPcbPatchRecord, 'patch' | 'placed_blocks'>> {
    const wsKey = normalizeWsKey(workspaceDir);
    const merged = new Map<string, StagedPcbPatchRecord>();
    if (workspaceDir) {
      const dir = path.resolve(workspaceDir, PCB_STAGED_DIR_REL);
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) as StagedPcbPatchRecord;
            if (raw?.staged_id && raw.patch) merged.set(normalizeIdMapKey(raw.staged_id), raw);
          } catch {
            /* ignore */
          }
        }
      }
    }
    const mem = memoryStaged.get(wsKey);
    if (mem) {
      for (const [k, v] of mem) merged.set(normalizeIdMapKey(k), v);
    }
    return [...merged.values()]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 20)
      .map(({ patch: _p, placed_blocks: _pb, ...meta }) => meta);
  }

  function updateStagedStatus(
    workspaceDir: string | undefined,
    stagedId: string,
    status: StagedPcbPatchRecord['status'],
    checkpointId?: string,
  ): void {
    const existing = loadStagedPatch(workspaceDir, stagedId);
    if (!existing) return;
    const updated: StagedPcbPatchRecord = {
      ...existing,
      status,
      ...(checkpointId ? { applied_checkpoint_id: checkpointId } : {}),
    };
    if (workspaceDir) {
      const fullPath = safeStagedFilePath(workspaceDir, stagedId);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify(updated, null, 2), 'utf8');
    }
    const wsKey = normalizeWsKey(workspaceDir);
    const map = memoryStaged.get(wsKey) ?? new Map<string, StagedPcbPatchRecord>();
    map.set(normalizeIdMapKey(stagedId), updated);
    memoryStaged.set(wsKey, map);
  }

  async function executeBuiltinCliTool(
    builtinKey: string,
    params: Record<string, unknown>,
    workspaceDir?: string,
    session?: string,
  ): Promise<Record<string, unknown>> {
    switch (builtinKey) {
      case 'cli.open_or_switch_pcb': {
        return args.patchService.runCliScript({
          script: OPEN_OR_SWITCH_PCB_CLI_SCRIPT,
          params,
          session,
          callerRole: 'pcb_floorplan',
          readOnly: false,
          noCommandGroup: true,
        });
      }
      case 'cli.import_changes': {
        return args.patchService.runNativeOp({
          op: {
            action: 'import_changes',
            ...(typeof params.schematic_uuid === 'string' && params.schematic_uuid.trim()
              ? { schematicUuid: params.schematic_uuid.trim() }
              : {}),
            force: params.force !== false,
          },
          workspaceDir,
          session,
        });
      }
      case 'cli.board_info': {
        const script = `
const boardInfo = eda.dmt_Board && eda.dmt_Board.getCurrentBoardInfo ? await eda.dmt_Board.getCurrentBoardInfo() : null;
const layers = eda.pcb_Layer && eda.pcb_Layer.getAllLayers ? await eda.pcb_Layer.getAllLayers() : [];
const parts = eda.pcb_PrimitiveComponent && eda.pcb_PrimitiveComponent.getAll ? await eda.pcb_PrimitiveComponent.getAll() : [];
const lines = eda.pcb_PrimitiveLine && eda.pcb_PrimitiveLine.getAll ? await eda.pcb_PrimitiveLine.getAll() : [];
const vias = eda.pcb_PrimitiveVia && eda.pcb_PrimitiveVia.getAll ? await eda.pcb_PrimitiveVia.getAll() : [];
const pours = eda.pcb_PrimitivePour && eda.pcb_PrimitivePour.getAll ? await eda.pcb_PrimitivePour.getAll() : [];
return {
  board: boardInfo,
  layerCount: Array.isArray(layers) ? layers.length : 0,
  layers: Array.isArray(layers) ? layers.slice(0, 24).map((l) => ({ id: l.id, name: l.name, type: l.type, status: l.layerStatus ?? l.status })) : [],
  counts: { parts: parts.length, tracks: lines.length, vias: vias.length, pours: pours.length },
};`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.design_rules_summary': {
        const script = `
const drcApi = eda.pcb_Drc || {};
const cfg = typeof drcApi.getCurrentRuleConfiguration === 'function'
  ? await drcApi.getCurrentRuleConfiguration()
  : (typeof drcApi.getRuleConfiguration === 'function' ? await drcApi.getRuleConfiguration() : null);
return { ruleConfiguration: cfg };`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.board_outline_read': {
        const cap = await args.patchService.captureLiveScene(session, { allowMissingOutline: true });
        const s = cap.scene;
        if (s.outlineMissing) {
          return {
            ok: true,
            has_outline: false,
            board_mm: null,
            polygon_vertex_count: 0,
            hole_count: 0,
            board_area_mm2: null,
            note: '当前 PCB 边框层 (Layer 11) 尚未绘制板框；可直接继续 Phase 1 局部成块，试拼后用 eda_pcb_set_board_outline 绘制板框',
          };
        }
        return {
          ok: true,
          has_outline: true,
          board_mm: {
            minX: r4(s.board.minXNm / 1e6),
            minY: r4(s.board.minYNm / 1e6),
            maxX: r4(s.board.maxXNm / 1e6),
            maxY: r4(s.board.maxYNm / 1e6),
            width: r4((s.board.maxXNm - s.board.minXNm) / 1e6),
            height: r4((s.board.maxYNm - s.board.minYNm) / 1e6),
          },
          polygon_vertex_count: s.boardPolygon?.length ?? 0,
          hole_count: s.boardHoles?.length ?? 0,
          board_area_mm2: s.boardAreaMm2 ?? null,
        };
      }
      case 'cli.layers_stackup_read': {
        const script = `
const layers = eda.pcb_Layer?.getAllLayers ? await eda.pcb_Layer.getAllLayers() : [];
const active = (Array.isArray(layers) ? layers : []).filter((l) => l && l.layerStatus !== 0 && l.layerStatus !== 'NOT_USED');
const copper = active.filter((l) => l.id === 1 || l.id === 2 || (l.id >= 15 && l.id <= 44));
return {
  copperLayerCount: copper.length,
  enabledCopperLayers: copper.map((l) => ({ id: l.id, name: l.name, type: l.type, status: l.layerStatus ?? l.status })),
  allActiveLayers: active.slice(0, 40).map((l) => ({ id: l.id, name: l.name, type: l.type })),
};`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.components_summary_read': {
        const script = `
const comps = eda.pcb_PrimitiveComponent?.getAll ? await eda.pcb_PrimitiveComponent.getAll() : [];
const filterSet = Array.isArray(args.refs) && args.refs.length ? new Set(args.refs.map((r) => String(r).trim().toUpperCase())) : null;
const lim = typeof args.limit === 'number' && args.limit > 0 ? Math.min(300, Math.floor(args.limit)) : 120;
const items = [];
let lockedCount = 0;
let dnpCount = 0;
for (const c of (Array.isArray(comps) ? comps : [])) {
  const ref = String(c.getState_Designator ? c.getState_Designator() : (c.designator ?? '')).trim();
  const locked = Boolean(c.getState_PrimitiveLock ? c.getState_PrimitiveLock() : c.primitiveLock);
  const bom = c.getState_AddIntoBom ? c.getState_AddIntoBom() : c.addIntoBom;
  const dnp = bom === false;
  if (locked) lockedCount++;
  if (dnp) dnpCount++;
  if (filterSet && !filterSet.has(ref.toUpperCase())) continue;
  if (items.length < lim) {
    items.push({
      ref,
      layer: c.getState_Layer ? c.getState_Layer() : c.layer,
      xMil: c.getState_X ? c.getState_X() : c.x,
      yMil: c.getState_Y ? c.getState_Y() : c.y,
      rot: c.getState_Rotation ? c.getState_Rotation() : c.rotation,
      locked,
      dnp,
    });
  }
}
return { total: Array.isArray(comps) ? comps.length : 0, lockedCount, dnpCount, returned: items.length, components: items };`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.components_geometry_read': {
        const script = `
const MIL = 0.0254;
const r3 = (n) => Math.round(n * 1000) / 1000;
const comps = eda.pcb_PrimitiveComponent?.getAll ? await eda.pcb_PrimitiveComponent.getAll() : [];
const bboxById = new Map();
if (typeof eda.pcb_Primitive?.findPrimitives === 'function') {
  let cursor;
  do {
    const page = await eda.pcb_Primitive.findPrimitives({ types: ['Component'], limit: 1000, cursor });
    for (const item of (page?.items || [])) {
      if (item?.primitiveId && item?.bbox) bboxById.set(String(item.primitiveId), item.bbox);
    }
    cursor = page?.nextCursor;
  } while (cursor);
}
const filterSet = Array.isArray(args.refs) && args.refs.length ? new Set(args.refs.map((r) => String(r).trim().toUpperCase())) : null;
const includePads = typeof args.include_pads === 'boolean' ? args.include_pads : Boolean(filterSet);
const topGapsN = typeof args.top_tightest_gaps === 'number' ? Math.max(0, Math.min(40, Math.floor(args.top_tightest_gaps))) : 12;
const lim = typeof args.limit === 'number' && args.limit > 0 ? Math.min(200, Math.floor(args.limit)) : 80;
let allPads = [];
if (includePads && typeof eda.pcb_PrimitivePad?.getAll === 'function') {
  const rawPads = (await eda.pcb_PrimitivePad.getAll()) || [];
  allPads = rawPads.map((p) => {
    let net = '';
    try { net = String(p.getState_Net?.() ?? ''); } catch {}
    let pd = null;
    try { pd = p.getState_Pad?.(); } catch {}
    const wMm = Array.isArray(pd) && Number.isFinite(Number(pd[1])) ? r3(Number(pd[1]) * MIL) : null;
    const hMm = Array.isArray(pd) && Number.isFinite(Number(pd[2])) ? r3(Number(pd[2]) * MIL) : null;
    const xMm = r3(Number(p.getState_X?.() ?? 0) * MIL);
    const yMm = r3(Number(p.getState_Y?.() ?? 0) * MIL);
    const pid = String(p.getState_PrimitiveId?.() ?? '');
    const compId = String(p.getState_ComponentId?.() ?? p.componentId ?? '');
    return {
      pid,
      compId,
      num: String(p.getState_PadNumber?.() ?? ''),
      net,
      layer: Number(p.getState_Layer?.() ?? 1),
      xMm,
      yMm,
      wMm,
      hMm,
      rotationDeg: Number(p.getState_Rotation?.() ?? 0),
    };
  });
}
const allBoxes = [];
const items = [];
for (const c of (Array.isArray(comps) ? comps : [])) {
  const pid = String(c.getState_PrimitiveId ? c.getState_PrimitiveId() : (c.primitiveId ?? ''));
  const ref = String(c.getState_Designator ? c.getState_Designator() : (c.designator ?? '')).trim();
  const layer = Number(c.getState_Layer ? c.getState_Layer() : (c.layer ?? 1));
  const xMm = r3(Number(c.getState_X ? c.getState_X() : (c.x ?? 0)) * MIL);
  const yMm = r3(Number(c.getState_Y ? c.getState_Y() : (c.y ?? 0)) * MIL);
  const rotationDeg = Number(c.getState_Rotation ? c.getState_Rotation() : (c.rotation ?? 0));
  const bom = c.getState_AddIntoBom ? c.getState_AddIntoBom() : c.addIntoBom;
  const dnp = bom === false;
  let footprint = '';
  try { footprint = String(c.getState_FootprintName?.() ?? c.getState_Footprint?.()?.name ?? c.footprintName ?? ''); } catch {}
  const bb = bboxById.get(pid);
  const boundsMm = bb && Number.isFinite(bb.left) && Number.isFinite(bb.right) && Number.isFinite(bb.top) && Number.isFinite(bb.bottom)
    ? {
        minX: r3(Math.min(bb.left, bb.right) * MIL),
        maxX: r3(Math.max(bb.left, bb.right) * MIL),
        minY: r3(Math.min(bb.top, bb.bottom) * MIL),
        maxY: r3(Math.max(bb.top, bb.bottom) * MIL),
      }
    : null;
  if (!dnp && boundsMm) {
    allBoxes.push({ ref, layer, b: boundsMm });
  }
  if (filterSet && !filterSet.has(ref.toUpperCase())) continue;
  if (items.length < lim) {
    let pads;
    if (includePads) {
      let shortPids = [];
      try {
        const sp = c.getState_Pads ? c.getState_Pads() : [];
        if (Array.isArray(sp)) shortPids = sp.map((x) => String(x?.primitiveId ?? '')).filter(Boolean);
      } catch {}
      const matched = allPads.filter((p) => {
        if (p.compId && pid && p.compId === pid) return true;
        if (shortPids.length && shortPids.some((s) => p.pid === s || p.pid.endsWith(s))) {
          if (!boundsMm) return true;
          return p.xMm >= boundsMm.minX - 0.5 && p.xMm <= boundsMm.maxX + 0.5 && p.yMm >= boundsMm.minY - 0.5 && p.yMm <= boundsMm.maxY + 0.5;
        }
        if (boundsMm && (p.layer === layer || p.layer === 12 || p.layer === 3)) {
          return p.xMm >= boundsMm.minX - 0.15 && p.xMm <= boundsMm.maxX + 0.15 && p.yMm >= boundsMm.minY - 0.15 && p.yMm <= boundsMm.maxY + 0.15;
        }
        return false;
      });
      pads = matched.map(({ num, net, layer: pl, xMm: px, yMm: py, wMm, hMm, rotationDeg: pr }) => ({
        num, net, layer: pl, xMm: px, yMm: py, wMm, hMm, rotationDeg: pr,
      }));
    }
    items.push({ ref, footprint, layer, xMm, yMm, rotationDeg, dnp, boundsMm, ...(pads ? { pads } : {}) });
  }
}
const tightestGaps = [];
if (topGapsN > 0) {
  for (let i = 0; i < allBoxes.length; i++) {
    for (let j = i + 1; j < allBoxes.length; j++) {
      const a = allBoxes[i], b = allBoxes[j];
      if (a.layer !== b.layer) continue;
      const dx = Math.max(0, Math.max(a.b.minX - b.b.maxX, b.b.minX - a.b.maxX));
      const dy = Math.max(0, Math.max(a.b.minY - b.b.maxY, b.b.minY - a.b.maxY));
      const gapMm = dx === 0 && dy === 0 ? -Math.min(
        Math.min(a.b.maxX, b.b.maxX) - Math.max(a.b.minX, b.b.minX),
        Math.min(a.b.maxY, b.b.maxY) - Math.max(a.b.minY, b.b.minY),
      ) : Math.hypot(dx, dy);
      if (gapMm < 2.0) {
        tightestGaps.push({ refA: a.ref, refB: b.ref, layer: a.layer, gapMm: r3(gapMm) });
      }
    }
  }
  tightestGaps.sort((a, b) => a.gapMm - b.gapMm);
}
return {
  total: Array.isArray(comps) ? comps.length : 0,
  returned: items.length,
  components: items,
  tightestGaps: tightestGaps.slice(0, topGapsN),
};`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.drc_ratlines_read': {
        const [rats, drc] = await Promise.all([
          args.patchService.runNativeOp({
            op: {
              action: 'ratlines',
              maxRatlines: typeof params.max_ratlines === 'number' ? params.max_ratlines : 100,
            },
            session,
          }),
          args.patchService.runNativeOp({
            op: {
              action: 'detailed_drc',
              includeGroups: true,
            },
            session,
          }),
        ]);
        const ratList = Array.isArray(rats.ratlines) ? rats.ratlines : [];
        const drcGroups = Array.isArray(drc.groups) ? (drc.groups as Array<Record<string, unknown>>) : [];
        const nonEmptyDrcGroups = drcGroups.filter((g) => {
          const c = typeof g?.count === 'number' ? g.count : Array.isArray(g?.items) ? g.items.length : 0;
          return c > 0;
        });
        return {
          ok: true,
          unroutedCount: rats.unroutedCount,
          complete: rats.complete,
          byNet: rats.byNet,
          zeroLengthCount: rats.zeroLengthCount,
          zeroLengthByNet: rats.zeroLengthByNet,
          truncated: Number(rats.unroutedCount) > Math.min(ratList.length, 30),
          ratlinesSample: ratList.slice(0, 30),
          drcSummary: {
            passed: drc.passed,
            complete: drc.complete,
            state: drc.state,
            failedItems: drc.failedItems,
            totalCount: drc.totalCount,
            byType: drc.byType,
            errorCount: drc.errorCount,
            warningCount: drc.warningCount,
            groups: (nonEmptyDrcGroups.length > 0 ? nonEmptyDrcGroups : drcGroups).slice(0, 24),
          },
        };
      }
      default:
        throw new Error(`未知内置 CLI 工具：${builtinKey}`);
    }
  }

  function saveBlock(workspaceDir: string | undefined, block: ModuleBlock): string | null {
    // Validate blockId BEFORE mutating memoryBlocks or filesystem!
    const cleanId = assertValidBlockId(block.blockId);
    const normalizedBlock = cleanId === block.blockId ? block : { ...block, blockId: cleanId };
    let savedPath: string | null = null;
    if (workspaceDir) {
      const fullPath = safeBlockFilePath(workspaceDir, cleanId);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify(normalizedBlock, null, 2), 'utf8');
      savedPath = fullPath;
    }
    const wsKey = normalizeWsKey(workspaceDir);
    const map = memoryBlocks.get(wsKey) ?? new Map<string, ModuleBlock>();
    map.set(normalizeIdMapKey(cleanId), normalizedBlock);
    memoryBlocks.set(wsKey, map);
    return savedPath;
  }

  function loadAllBlocks(workspaceDir?: string): ModuleBlock[] {
    const wsKey = normalizeWsKey(workspaceDir);
    const merged = new Map<string, ModuleBlock>();
    if (workspaceDir) {
      const dir = path.resolve(workspaceDir, PCB_BLOCKS_DIR_REL);
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) as ModuleBlock;
            if (raw?.blockId && Array.isArray(raw.variants) && raw.variants.length > 0) {
              merged.set(normalizeIdMapKey(raw.blockId), raw);
            }
          } catch {
            /* ignore corrupted json */
          }
        }
      }
    }
    const mem = memoryBlocks.get(wsKey);
    if (mem) {
      for (const [k, v] of mem) merged.set(normalizeIdMapKey(k), v);
    }
    return [...merged.values()].sort((a, b) => a.blockId.localeCompare(b.blockId));
  }

  function deleteBlocks(req: {
    workspaceDir?: string;
    block_id?: string;
    block_ids?: string[];
    clear_all?: boolean;
    allowedModuleId?: string;
  }): {
    ok: true;
    action: 'delete';
    deleted_block_ids: string[];
    not_found_block_ids: string[];
    remaining_block_ids: string[];
  } {
    const wsKey = normalizeWsKey(req.workspaceDir);
    const allBefore = loadAllBlocks(req.workspaceDir);
    let targets: string[] = [];
    if (req.clear_all === true) {
      if (req.allowedModuleId) {
        throw new Error('权限拦截：pcb_layout 仅允许删除自身绑定的 module_id 拼块，禁止 clear_all 清空全工程拼块');
      }
      targets = allBefore.map((b) => b.blockId);
    } else {
      const rawIds = [
        ...(typeof req.block_id === 'string' && req.block_id.trim() ? [req.block_id.trim()] : []),
        ...(Array.isArray(req.block_ids)
          ? req.block_ids.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
          : []),
      ];
      targets = [...new Set(rawIds)];
      if (targets.length === 0) {
        throw new Error('delete 缺少目标 block_id / block_ids（或传 clear_all=true 清空历史块缓存）');
      }
      for (const id of targets) {
        const clean = assertValidBlockId(id);
        if (req.allowedModuleId && normalizeIdMapKey(clean) !== normalizeIdMapKey(req.allowedModuleId)) {
          throw new Error(`权限拦截：pcb_layout 仅允许删除自身绑定的模块 "${req.allowedModuleId}"，不可删除 "${clean}"`);
        }
      }
    }

    const mem = memoryBlocks.get(wsKey);
    const deleted: string[] = [];
    const notFound: string[] = [];
    for (const rawId of targets) {
      const cleanId = assertValidBlockId(rawId);
      const normKey = normalizeIdMapKey(cleanId);
      let existed = false;
      if (mem && mem.has(normKey)) {
        mem.delete(normKey);
        existed = true;
      }
      if (req.workspaceDir) {
        const fullPath = safeBlockFilePath(req.workspaceDir, cleanId);
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
          existed = true;
        } else {
          // Case-insensitive match on Windows / case-variant file names inside .eda-agent/pcb-blocks
          const dir = path.resolve(req.workspaceDir, PCB_BLOCKS_DIR_REL);
          if (fs.existsSync(dir)) {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
              const stem = entry.name.slice(0, -5);
              if (normalizeIdMapKey(stem) === normKey) {
                fs.unlinkSync(path.join(dir, entry.name));
                existed = true;
              }
            }
          }
        }
      }
      if (existed) deleted.push(cleanId);
      else notFound.push(cleanId);
    }

    return {
      ok: true,
      action: 'delete',
      deleted_block_ids: deleted,
      not_found_block_ids: notFound,
      remaining_block_ids: loadAllBlocks(req.workspaceDir).map((b) => b.blockId),
    };
  }

  function getLockedRefs(scene: Scene | undefined, workspaceDir?: string): string[] {
    return [...args.patchService.resolveLockedRefs(scene, workspaceDir)];
  }

  async function resolveScene(
    sceneOverride?: Scene,
    session?: string,
    opts?: { allowMissingOutline?: boolean },
  ): Promise<Scene> {
    if (sceneOverride) return sceneOverride;
    const cap = await args.patchService.captureLiveScene(session, opts);
    return cap.scene;
  }

  /**
   * Dispatch any built-in Library 5 tool by `builtin_key`.
   */
  async function executeBuiltinTool(
    builtinKey: string,
    scene: Scene,
    params: Record<string, unknown>,
    workspaceDir?: string,
    session?: string,
    callerCtx?: { callerRole?: string; boundReworkRefs?: string[] },
  ): Promise<{
    resultKind: PcbToolKind;
    block?: ModuleBlock;
    patch?: PcbPatch;
    meta?: Record<string, unknown>;
    analysis?: unknown;
    previewPngBase64?: string;
    reworkScope?: StagedPcbPatchRecord['rework_scope'];
  }> {
    const netMeta = projectNetMetaFromBrief(workspaceDir);
    const blockId = builtinKey.startsWith('block.')
      ? assertValidBlockId(String(params.block_id ?? params.blockId ?? 'block_1'))
      : String(params.block_id ?? params.blockId ?? 'block_1').trim();
    let refs = Array.isArray(params.refs)
      ? (params.refs as unknown[]).map((r) => String(r ?? '').trim()).filter(Boolean)
      : [];
    if (refs.length === 0 && builtinKey.startsWith('block.') && workspaceDir) {
      const brief = readPcbBrief(workspaceDir);
      const foundMod = brief?.modules?.find(
        (m) => m.id.toLowerCase() === blockId.toLowerCase() || m.name.toLowerCase() === blockId.toLowerCase(),
      );
      if (foundMod?.refs?.length) refs = foundMod.refs;
    }
    const edgePref =
      typeof (params.edge_preference ?? params.edge) === 'string' &&
      ['N', 'S', 'E', 'W'].includes(String(params.edge_preference ?? params.edge).toUpperCase())
        ? (String(params.edge_preference ?? params.edge).toUpperCase() as CardinalSide)
        : null;

    switch (builtinKey) {
      case 'block.ic_star_micro': {
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const block = await synthesizeIcStarMicroBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          anchorRef: typeof params.anchor_ref === 'string' ? params.anchor_ref : undefined,
          edgePreference: edgePref,
          microTier: params.micro_tier === 'turbo' ? 'turbo' : 'fast',
          judgeMode: params.judge_mode === 'copper' ? 'copper' : 'balanced',
          allowBottomFlip: typeof params.allow_bottom_flip === 'boolean' ? params.allow_bottom_flip : undefined,
          defaultLayer: params.default_layer === 1 || params.default_layer === 2 ? (params.default_layer as 1 | 2) : undefined,
          netMeta,
          constraints,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.passive_array': {
        const block = synthesizePassiveArrayBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.power_loop': {
        const block = await synthesizePowerLoopBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          anchorRef: typeof params.anchor_ref === 'string' ? params.anchor_ref : undefined,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.edge_connector_bank': {
        const block = synthesizeEdgeConnectorBankBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.circular_array': {
        const block = synthesizeCircularArrayBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'route.rust_3d': {
        const routed = await buildRoute3DPatchFromScene(scene, params, workspaceDir);
        let bottleneckDiagnostics: Array<Record<string, unknown>> | undefined;
        const routingHints: string[] = [];
        const explicitScalarWidth =
          typeof params.track_width_mm === 'number' && Number.isFinite(params.track_width_mm)
            ? params.track_width_mm
            : undefined;
        const explicitScalarClr =
          typeof params.clearance_mm === 'number' && Number.isFinite(params.clearance_mm)
            ? params.clearance_mm
            : undefined;
        if (routed.unresolved.length > 0) {
          const constraintsForDiag = workspaceDir ? readPcbConstraints(workspaceDir) : null;
          const uniqueNets = [...new Set(routed.unresolved.map((u) => u.net).filter(Boolean))].slice(0, 6);
          const netClearOverride = parseNumericMap(params.net_clearances_mm);
          const shadowedByRuleNets: string[] = [];
          const wideUnresolvedDesc: string[] = [];
          const wideSuggestionWidths: Record<string, number> = {};
          const wideSuggestionClrs: Record<string, number> = {};
          let hasUnresolvedGndOn2L = false;

          bottleneckDiagnostics = uniqueNets.map((net) => {
            const rule = resolveNetRoutingRule(net, { constraints: constraintsForDiag });
            const widthMm = routed.netWidthsMm[net] ?? rule.widthMm;
            const widthSource = routed.netWidthSources[net] ?? rule.source;
            const reqClrMm =
              routed.netClearancesMm[net] ?? netClearOverride?.[net] ?? explicitScalarClr ?? rule.clearanceMm;
            const corridorMm = Math.round((widthMm + 2 * reqClrMm) * 1000) / 1000;
            if (
              widthSource === 'net_rule' &&
              ((explicitScalarWidth !== undefined && explicitScalarWidth + 1e-4 < widthMm) ||
                (explicitScalarClr !== undefined && explicitScalarClr + 1e-4 < reqClrMm))
            ) {
              shadowedByRuleNets.push(`${net}(规则=${widthMm}/${reqClrMm}mm)`);
            }
            if (widthMm >= 0.25 || reqClrMm > 0.16) {
              const targetW = isGndNetName(net) ? 0.2 : Math.max(0.15, Math.min(0.25, Math.round(widthMm * 0.6 * 100) / 100));
              wideUnresolvedDesc.push(`${net}(宽${widthMm}/距${reqClrMm}mm,走廊${corridorMm}mm,来源:${widthSource})`);
              wideSuggestionWidths[net] = targetW;
              if (reqClrMm > 0.15) wideSuggestionClrs[net] = 0.15;
            }
            if (isGndNetName(net) && routed.layersUsed.length <= 2) {
              hasUnresolvedGndOn2L = true;
            }
            const diag = analyzeNetBottleneck(scene, {
              net,
              requiredClearanceMm: reqClrMm,
              minDrcClearanceMm: Math.min(0.15, reqClrMm),
              trackWidthMm: widthMm,
            });
            return {
              net: diag.net,
              status: diag.status,
              track_width_mm: widthMm,
              width_source: widthSource,
              corridor_footprint_mm: corridorMm,
              widest_clearance_mm: diag.widestClearanceMm,
              required_clearance_mm: diag.requiredClearanceMm,
              bottleneck_point: diag.bottleneck,
              blockers: diag.blockers.slice(0, 5),
              recommendation: diag.recommendation,
            };
          });

          if (shadowedByRuleNets.length > 0) {
            routingHints.push(
              `注意：单次传入的 track_width_mm/clearance_mm 不会覆盖 pcb-constraints.yaml 的 net_rules（被覆盖：${shadowedByRuleNets.join('、')}）；如需强制覆写，请改传 net_widths_mm 与 net_clearances_mm。`,
            );
          }
          if (wideUnresolvedDesc.length > 0) {
            const clrPart =
              Object.keys(wideSuggestionClrs).length > 0
                ? `, net_clearances_mm: ${JSON.stringify(wideSuggestionClrs)}`
                : '';
            routingHints.push(
              `未布通网络线宽/间距偏粗：${wideUnresolvedDesc.join('；')}。若为小电流 IC 支路或拥塞通道（1oz 外层 0.15mm≈0.5A / 0.20mm≈0.65A / 0.25mm≈0.75A），可直接重调 route.rust_3d 并传 net_widths_mm: ${JSON.stringify(wideSuggestionWidths)}${clrPart} 覆写降宽重布（无需原宽反复重试）。`,
            );
          }
          if (hasUnresolvedGndOn2L) {
            routingHints.push(
              `2层板 GND 无需全程硬拉粗地线：确认所有非 GND 信号与电源网已 0 飞线后，请直接调 pour.gnd_plane({ layers: [2] })（或 [1, 2]）铺地铜自动连通大部分 GND 焊盘，若铺铜后仍剩少数 GND 孤岛飞线，直接调 via.stitch_gnd({}, apply=true)（或 via.add 补单孔）一键打缝合地孔并重建铺铜即可清零！`,
            );
          }
          const nonGndUnresolved = routed.unresolved.filter((u) => !isGndNetName(u.net));
          if (nonGndUnresolved.length > 0) {
            routingHints.push(
              `防死胡同升级路径：若因前序走线封死逃逸口导致未通，请立刻调 route.joint_reroute({ target_nets: ${JSON.stringify([...new Set(nonGndUnresolved.map((u) => u.net))].slice(0, 8))} }) 自动拆挡路网联合协商重布；若因周边阻容/器件过挤连重布也解不开，严禁拿裸 cli_script 硬挪已连线器件，请调 place.rework_region（复杂热区 ≥6 件直接派 pcb_layout 原地返工）在实板原地沙盘大胆拆旧线并批量调布局后一次原子落盘！`,
            );
          }
        }
        const meta = {
          routed_segments: routed.routedSegments,
          via_count: routed.viaCount,
          layers_used: routed.layersUsed,
          unresolved: routed.unresolved,
          ...(bottleneckDiagnostics?.length ? { bottleneck_diagnostics: bottleneckDiagnostics } : {}),
          ...(routingHints.length ? { routing_hints: routingHints } : {}),
          already_routed_nets: routed.alreadyRoutedNets,
          skipped_intra_block_edges: routed.skippedIntraBlockEdges,
          existing_tracks_respected: routed.existingTracksRespected,
          duration_ms: routed.durationMs,
          net_widths_mm: routed.netWidthsMm,
          net_clearances_mm: routed.netClearancesMm,
          net_vias_mm: routed.netViasMm,
          corner_style: routed.cornerStyle,
          smoothed_corners: routed.smoothedCorners,
          ...(routed.smoothedCurves > 0 ? { smoothed_curves: routed.smoothedCurves } : {}),
        };
        if (routed.routedSegments === 0 && routed.viaCount === 0 && routed.unresolved.length === 0) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: 'already_routed',
              message: `全部 ${routed.alreadyRoutedNets.length} 个目标网络已由继承块内铜皮或既有走线连通，无需重复布线。`,
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: routed.patch,
          meta,
        };
      }
      case 'via.resize': {
        const resized = buildViaResizePatchFromScene(scene, params, workspaceDir);
        const meta = {
          matched_vias: resized.matchedCount,
          summary_by_net: resized.summaryByNet,
        };
        if (resized.matchedCount === 0) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: 'no_matching_vias',
              message: '当前实板未找到符合筛选条件的过孔，未生成修改补丁。',
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: resized.patch,
          meta,
        };
      }
      case 'route.gloss_tracks': {
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const glossed = buildGlossTracksPatchFromScene(scene, params, constraints);
        const meta = {
          corner_style: glossed.cornerStyle,
          glossed_chains: glossed.glossedChains,
          chamfered_corners: glossed.chamferedCorners,
          smoothed_curves: glossed.smoothedCurves,
          collapsed_jogs: glossed.collapsedJogs,
          removed_stubs: glossed.removedStubs,
          removed_duplicates: glossed.removedDuplicates,
          affected_nets: glossed.affectedNets,
        };
        if (
          glossed.glossedChains === 0 &&
          glossed.removedStubs === 0 &&
          glossed.removedDuplicates === 0
        ) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: 'already_clean',
              message: '所选走线已无需要精修的 90° 尖角、微台阶或悬空死线头，未生成修改补丁。',
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: glossed.patch,
          meta,
        };
      }
      case 'route.ripup_nets': {
        const ripped = buildRipupNetsPatchFromScene(scene, params);
        const meta = {
          deleted_tracks: ripped.deletedTracks,
          deleted_vias: ripped.deletedVias,
          summary_by_net: ripped.summaryByNet,
        };
        if (ripped.deletedTracks === 0 && ripped.deletedVias === 0) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: 'no_matching_copper',
              message: '当前实板未找到符合筛选条件的走线或过孔，未生成拆除补丁。',
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: ripped.patch,
          meta,
        };
      }
      case 'place.rework_region': {
        const applyStagedIdRaw =
          typeof params.apply_staged_id === 'string' ? params.apply_staged_id.trim() : '';
        if (applyStagedIdRaw) {
          if (callerCtx?.callerRole === 'pcb_layout') {
            throw new Error('权限拦截：pcb_layout 仅限纯沙箱推演（apply=false），禁止直接落盘 apply_staged_id');
          }
          const staged = loadStagedPatch(workspaceDir, applyStagedIdRaw);
          if (!staged) {
            throw new Error(`未找到待落盘的局部返工暂存单：${applyStagedIdRaw}`);
          }
          if (staged.source !== 'place.rework_region') {
            throw new Error(
              `暂存单 ${applyStagedIdRaw} 来源为 "${staged.source}"，非 place.rework_region 局部返工单（整板摆件单请交 pcb_review 终审落盘）`,
            );
          }
          const curStamp = computeSceneStamp(scene, getLockedRefs(scene, workspaceDir));
          if (staged.scene_stamp && staged.scene_stamp !== curStamp && params.ignore_stamp !== true) {
            throw new Error(
              `实板状态已漂移（暂存单 stamp=${staged.scene_stamp} != 当前实板 ${curStamp}），请重跑 place.rework_region 刷新补丁后再落盘`,
            );
          }
          return {
            resultKind: 'patch',
            patch: staged.patch,
            meta: {
              applied_from_staged_id: staged.staged_id,
              rework_scope: staged.rework_scope,
            },
            reworkScope: staged.rework_scope,
          };
        }

        const rework = await buildRegionReworkPatchFromScene(scene, params, {
          workspaceDir,
          lockedRefs: getLockedRefs(scene, workspaceDir),
          allowedReworkRefs:
            callerCtx?.callerRole === 'pcb_layout' && callerCtx.boundReworkRefs?.length
              ? callerCtx.boundReworkRefs
              : undefined,
        });
        const rendered = await renderRegionReworkPng({
          visual: rework.visual,
          headerNote: `Rework [${rework.triageStatus}] | Refs:${rework.reworkRefs.length} | Unresolved ${rework.beforeUnresolved}->${rework.afterUnresolved} | Ripped T:${rework.rippedTracks} V:${rework.rippedVias} | Anchors:${rework.boundaryAnchors}`,
        });
        const reworkScope: StagedPcbPatchRecord['rework_scope'] = {
          allowed_refs: rework.reworkRefs,
          rework_box_mm: rework.reworkBoxMm,
          triage_status: rework.triageStatus,
        };
        const meta: Record<string, unknown> = {
          triage_status: rework.triageStatus,
          rework_refs: rework.reworkRefs,
          rework_box_mm: rework.reworkBoxMm,
          ripup_mode: rework.ripupMode,
          moved_parts: rework.movedParts.map((m) => ({
            ref: m.ref,
            x_mm: m.xMm,
            y_mm: m.yMm,
            rotation_deg: m.rotationDeg,
            layer: m.layer,
          })),
          ...(rework.autoLegalizedRefs.length ? { auto_legalized_refs: rework.autoLegalizedRefs } : {}),
          ripped_tracks: rework.rippedTracks,
          ripped_vias: rework.rippedVias,
          preserved_exterior_stubs: rework.preservedExteriorStubs,
          boundary_anchors: rework.boundaryAnchors,
          routed_segments: rework.routedSegments,
          added_vias: rework.addedVias,
          before_unresolved: rework.beforeUnresolved,
          after_unresolved: rework.afterUnresolved,
          unresolved: rework.unresolved,
          ...(rework.blockingOutsideNets.length ? { blocking_outside_nets: rework.blockingOutsideNets } : {}),
          ...(rework.suggestedExpandMm ? { suggested_expand_mm: rework.suggestedExpandMm } : {}),
          ...(rework.hotspotsMm.length ? { hotspots_mm: rework.hotspotsMm } : {}),
          ...(rework.nudgeProposalsMm.length ? { nudge_proposals_mm: rework.nudgeProposalsMm } : {}),
          ...(rework.validationErrors.length ? { validation_errors: rework.validationErrors } : {}),
          ...(rework.validationWarnings.length ? { validation_warnings: rework.validationWarnings } : {}),
          duration_ms: rework.durationMs,
        };
        if (!rework.ok) {
          return {
            resultKind: 'analyze',
            analysis: {
              ok: false,
              message: `L1 离线几何/铜皮碰撞校验未通过（未执行 3D 重布与落盘）：${rework.validationErrors.slice(0, 3).join('；')}`,
              ...meta,
            },
            meta,
            previewPngBase64: rendered?.pngBase64,
            reworkScope,
          };
        }
        return {
          resultKind: 'patch',
          patch: rework.patch,
          meta,
          previewPngBase64: rendered?.pngBase64,
          reworkScope,
        };
      }
      case 'route.joint_reroute': {
        const jr = await buildJointReroutePatchFromScene(scene, params, {
          workspaceDir,
          lockedRefs: getLockedRefs(scene, workspaceDir),
        });
        const meta: Record<string, unknown> = {
          improved: jr.improved,
          target_nets: jr.targetNets,
          ripped_blocking_nets: jr.rippedBlockingNets,
          ripped_tracks: jr.rippedTracks,
          ripped_vias: jr.rippedVias,
          routed_segments: jr.routedSegments,
          added_vias: jr.addedVias,
          before_unresolved: jr.beforeUnresolved,
          after_unresolved: jr.afterUnresolved,
          ...(jr.regressedBlockingNets.length ? { regressed_blocking_nets: jr.regressedBlockingNets } : {}),
          unresolved: jr.unresolved,
          ...(jr.hotspotsMm.length ? { hotspots_mm: jr.hotspotsMm } : {}),
          ...(jr.nudgeProposalsMm.length ? { nudge_proposals_mm: jr.nudgeProposalsMm } : {}),
          ...(jr.recommendedReworkRefs.length ? { recommended_rework_refs: jr.recommendedReworkRefs } : {}),
          recommended_next_step: jr.recommendedNextStep,
          duration_ms: jr.durationMs,
        };
        if (!jr.improved) {
          return {
            resultKind: 'analyze',
            analysis: {
              ok: jr.beforeUnresolved === 0,
              status: jr.beforeUnresolved === 0 ? 'already_routed' : 'no_monotonic_improvement',
              message: jr.recommendedNextStep,
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: jr.patch,
          meta,
        };
      }
      case 'analyze.congestion_probe': {
        const probe = await runCongestionProbeOnScene(scene, params, {
          workspaceDir,
          lockedRefs: getLockedRefs(scene, workspaceDir),
        });
        return {
          resultKind: 'analyze',
          analysis: {
            degraded: probe.degraded,
            ...(probe.degraded_reason ? { degraded_reason: probe.degraded_reason } : {}),
            probe_mode: true,
            rescue_state: probe.rescueState,
            total_nets_probed: probe.totalNetsProbed,
            total_connections: probe.totalConnections,
            routed_connections: probe.routedConnections,
            unresolved_count: probe.unresolvedCount,
            unresolved_nets: probe.unresolvedNets,
            unresolved: probe.unresolved,
            hotspots_mm: probe.hotspotsMm,
            ...(probe.padSealingCandidates.length
              ? { pad_sealing_candidates: probe.padSealingCandidates }
              : {}),
            nudge_proposals_mm: probe.nudgeProposalsMm,
            recommended_rework_refs: probe.recommendedReworkRefs,
            recommendation: probe.recommendation,
            duration_ms: probe.durationMs,
          },
        };
      }
      case 'via.nudge_off_pad': {
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const nudged = buildNudgeViaOffPadPatchFromScene(scene, params, constraints);
        const meta = {
          nudged_count: nudged.nudgedVias.length,
          skipped_count: nudged.skippedVias.length,
          nudged_vias: nudged.nudgedVias,
          ...(nudged.skippedVias.length ? { skipped_vias: nudged.skippedVias } : {}),
        };
        if (nudged.nudgedVias.length === 0) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: nudged.skippedVias.length > 0 ? 'blocked_no_room' : 'all_vias_clear',
              message:
                nudged.skippedVias.length > 0
                  ? `检测到 ${nudged.skippedVias.length} 颗过孔紧贴/压焊盘，但在允许半径内无合规空位，请查看 skipped_vias 后改用 route.ripup_nets 重布。`
                  : '所选过孔均已满足焊盘安全净距，无需推离。',
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: nudged.patch,
          meta,
        };
      }
      case 'via.add': {
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const added = buildAddViasPatchFromScene(scene, params, constraints);
        const meta = {
          placed_count: added.placedVias.length,
          skipped_count: added.skippedVias.length,
          placed_vias: added.placedVias,
          ...(added.skippedVias.length ? { skipped_vias: added.skippedVias } : {}),
          rebuild_copper: Boolean(added.patch.rebuildCopper),
        };
        if (added.placedVias.length === 0) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: 'blocked_no_room',
              message: `请求补放的过孔均因间距/净空冲突未落位，请检查 skipped_vias 并微调坐标或增大 auto_nudge_mm。`,
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: added.patch,
          meta,
        };
      }
      case 'via.stitch_gnd': {
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const hasExplicitTargets =
          (Array.isArray(params.refs) && params.refs.length > 0) ||
          (Array.isArray(params.pads) && params.pads.length > 0) ||
          (Array.isArray(params.ratlines) && params.ratlines.length > 0);
        let liveRatlines: StitchRatlineHint[] | undefined;
        if (!hasExplicitTargets) {
          try {
            const rats = await args.patchService.runNativeOp({
              op: { action: 'ratlines', maxRatlines: 200 },
              session,
            });
            if (Array.isArray(rats?.ratlines)) {
              liveRatlines = rats.ratlines as StitchRatlineHint[];
            }
          } catch {
            // Offline scene or unavailable native op: fall back cleanly
          }
        }
        const stitched = buildStitchGndViasPatchFromScene(scene, params, constraints, liveRatlines);
        const meta = {
          net: stitched.net,
          target_pad_count: stitched.targetPadCount,
          vias_placed: stitched.viasPlaced,
          bridges_added: stitched.bridgesAdded,
          stitched_pads: stitched.stitchedPads,
          ...(stitched.skippedPads.length ? { skipped_pads: stitched.skippedPads } : {}),
          rebuild_copper: Boolean(stitched.patch.rebuildCopper),
        };
        if (stitched.viasPlaced === 0 && stitched.bridgesAdded === 0) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: stitched.targetPadCount === 0 ? 'already_connected' : 'blocked_no_room',
              message:
                stitched.targetPadCount === 0
                  ? `未检测到未连通的 ${stitched.net} 孤岛飞线焊盘，无需补缝合过孔。`
                  : `检测到 ${stitched.targetPadCount} 个 ${stitched.net} 孤岛焊盘，但在允许半径内无安全过孔位，请查看 skipped_pads 并考虑增大 max_offset_mm 或调 via.add 手动指定空位。`,
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: stitched.patch,
          meta,
        };
      }
      case 'route.bus_plan': {
        const req = params.request as BusPlanRequestInput;
        if (!req || typeof req !== 'object' || !Array.isArray(req.lanes) || req.lanes.length === 0) {
          throw new Error('route.bus_plan 缺少有效 request: BusPlanRequestInput（需含 lanes[]）');
        }
        assertCleanRustNumber(req.gridNm, 'gridNm');
        assertCleanRustNumber(req.pitchNm, 'pitchNm');
        assertCleanRustNumber(req.laneWidthNm, 'laneWidthNm');
        assertCleanRustNumber(req.clearanceNm, 'clearanceNm');
        assertCleanRustNumber(req.viaDiameterNm, 'viaDiameterNm');
        assertCleanRustNumber(req.viaHoleNm, 'viaHoleNm');
        assertCleanRustNumber(req.viaGapNm, 'viaGapNm');
        const res = await runBusPlanRust(req);
        if (!res) throw new Error('Rust eda-core-cli 不可用，无法运行 BUS_PLAN');
        const laneNetById = new Map(req.lanes.map((l) => [l.laneId, l.net]));
        const addVias: NonNullable<PcbPatch['addVias']> = res.vias.map((v) => ({
          net: laneNetById.get(v.laneId) ?? v.laneId,
          xMm: r4(v.xNm / 1e6),
          yMm: r4(v.yNm / 1e6),
          holeMm: r4(req.viaHoleNm / 1e6),
          diameterMm: r4(req.viaDiameterNm / 1e6),
        }));
        const meta = {
          lane_count: res.laneCount,
          crossing_count: res.crossingCount,
          layer_changes: res.layerChanges,
          physical_barrels: res.physicalBarrels,
          optimality_proved: res.optimalityProved,
          plan_corridors: res.planCorridors,
          duration_ms: res.durationMs,
        };
        if (addVias.length === 0) {
          return { resultKind: 'analyze', analysis: { status: 'planar_zero_via', ...meta }, meta };
        }
        return {
          resultKind: 'patch',
          patch: {
            label: `bus-plan-${res.laneCount}-lanes`,
            source: 'library_tool',
            addVias,
          },
          meta,
        };
      }
      case 'route.tune_single': {
        const req = params.request as TuneSingleRequestInput;
        if (!req || typeof req !== 'object' || !req.zone || typeof req.zone !== 'object') {
          throw new Error('route.tune_single 缺少有效 request.zone 参数');
        }
        assertCleanRustNumber(req.zone.layer, 'zone.layer');
        assertCleanRustNumber(req.zone.widthNm, 'zone.widthNm');
        assertCleanRustNumber(req.targetLenNm, 'targetLenNm');
        assertNoControlChars(req.net, 'net');
        const res = await tuneSingleWithRustWorker(req);
        return {
          resultKind: 'patch',
          patch: {
            label: `tune-single-${req.net}`,
            source: 'library_tool',
            addTracks: [
              {
                net: req.net,
                layer: req.zone.layer,
                widthMm: r4(req.zone.widthNm / 1e6),
                pointsMm: res.points.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
              },
            ],
          },
          meta: {
            bumps_placed: res.bumpsPlaced,
            total_len_mm: res.totalLenMm,
            duration_ms: res.durationMs,
          },
        };
      }
      case 'route.tune_diff_pair': {
        const req = params.request as TuneDiffRequestInput;
        if (!req || typeof req !== 'object' || !req.zone || typeof req.zone !== 'object') {
          throw new Error('route.tune_diff_pair 缺少有效 request.zone 参数');
        }
        assertCleanRustNumber(req.zone.layer, 'zone.layer');
        assertCleanRustNumber(req.zone.widthNm, 'zone.widthNm');
        assertCleanRustNumber(req.targetLenNm, 'targetLenNm');
        assertNoControlChars(req.pairName, 'pairName');
        assertNoControlChars(req.posNet, 'posNet');
        assertNoControlChars(req.negNet, 'negNet');
        const res = await tuneDiffPairWithRustWorker(req);
        return {
          resultKind: 'patch',
          patch: {
            label: `tune-diff-${req.pairName}`,
            source: 'library_tool',
            addTracks: [
              {
                net: req.posNet,
                layer: req.zone.layer,
                widthMm: r4(req.zone.widthNm / 1e6),
                pointsMm: res.posPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
              },
              {
                net: req.negNet,
                layer: req.zone.layer,
                widthMm: r4(req.zone.widthNm / 1e6),
                pointsMm: res.negPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
              },
            ],
          },
          meta: {
            bumps_placed: res.bumpsPlaced,
            delta_len_mm: res.deltaLenMm,
            parallel_ratio: res.parallelRatio,
            commit_ready: res.commitReady,
            duration_ms: res.durationMs,
          },
        };
      }
      case 'route.tune_bus': {
        const req = params.request as TuneBusRequestInput;
        if (!req || typeof req !== 'object' || !Array.isArray(req.lanes) || req.lanes.length === 0) {
          throw new Error('route.tune_bus 缺少有效 request.lanes[] 参数');
        }
        assertCleanRustNumber(req.interLaneClearanceNm, 'interLaneClearanceNm');
        assertCleanRustNumber(req.obstacleClearanceNm, 'obstacleClearanceNm');
        assertNoControlChars(req.groupName, 'groupName');
        const res = await runTuneBusRust(req);
        if (!res) throw new Error('Rust eda-core-cli 不可用，无法运行 TUNE_BUS');
        const laneById = new Map(req.lanes.map((l) => [l.laneId, l]));
        const addTracks: NonNullable<PcbPatch['addTracks']> = [];
        for (const outLane of res.lanes) {
          const spec = laneById.get(outLane.laneId);
          const layer = spec?.tuneLayer ?? 1;
          const widthMm = r4((spec?.widthNm ?? 200_000) / 1e6);
          const primaryNet = spec ? (spec.kind === 'diff_pair' ? spec.posNet : spec.net) : outLane.laneId;
          if (outLane.posPoints.length >= 2) {
            addTracks.push({
              net: primaryNet,
              layer,
              widthMm,
              pointsMm: outLane.posPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
            });
          }
          if (outLane.negPoints.length >= 2 && spec?.kind === 'diff_pair') {
            addTracks.push({
              net: spec.negNet,
              layer,
              widthMm,
              pointsMm: outLane.negPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
            });
          }
        }
        return {
          resultKind: 'patch',
          patch: {
            label: `tune-bus-${req.groupName}`,
            source: 'library_tool',
            addTracks,
          },
          meta: {
            lane_count: res.laneCount,
            target_delay_fs: res.targetDelayFs,
            max_group_skew_fs: res.maxGroupSkewFs,
            duration_ms: res.durationMs,
          },
        };
      }
      case 'pour.gnd_plane': {
        const patch = buildGndPlanePourPatch(scene, params);
        return { resultKind: 'patch', patch };
      }
      case 'coil.planar_spiral': {
        const generated = await buildPlanarCoilPatchFromScene(scene, params);
        const { patch, previewPngBase64, ...meta } = generated;
        return {
          resultKind: 'patch',
          patch,
          ...(previewPngBase64 ? { previewPngBase64 } : {}),
          meta,
        };
      }
      case 'silk.auto_designators': {
        const lockedSet = args.patchService.resolveLockedRefs(scene, workspaceDir);
        const res = buildAutoDesignatorsSilkPatch(
          scene,
          {
            ...(Array.isArray(params.refs) ? { refs: (params.refs as unknown[]).map((r) => String(r ?? '').trim()).filter(Boolean) } : {}),
            ...(params.sides === 'top' || params.sides === 'bottom' || params.sides === 'both' ? { sides: params.sides } : {}),
            ...(typeof params.font_size_mm === 'number' ? { fontSizeMm: params.font_size_mm } : {}),
            ...(typeof params.min_font_size_mm === 'number' ? { minFontSizeMm: params.min_font_size_mm } : {}),
            ...(typeof params.line_width_mm === 'number' ? { lineWidthMm: params.line_width_mm } : {}),
            ...(typeof params.offset_mm === 'number' ? { offsetMm: params.offset_mm } : {}),
            ...(typeof params.pad_clearance_mm === 'number' ? { padClearanceMm: params.pad_clearance_mm } : {}),
            ...(params.ic_center === 'prefer' || params.ic_center === 'fallback' || params.ic_center === 'never'
              ? { icCenter: params.ic_center }
              : {}),
            ...(params.overflow_policy === 'move_to_assembly' ||
            params.overflow_policy === 'inside_body' ||
            params.overflow_policy === 'hide'
              ? { overflowPolicy: params.overflow_policy }
              : {}),
          },
          lockedSet,
        );
        const preview = await renderSilkscreenPreviewPng(scene, res.patch, {
          side: params.sides === 'top' || params.sides === 'bottom' ? params.sides : 'both',
          title: `SILK · AUTO DESIGNATORS (${res.stats.placedClean} clean / ${res.stats.movedToAssembly} asm)`,
        });
        return {
          resultKind: 'patch',
          patch: res.patch,
          previewPngBase64: preview.pngBase64,
          meta: {
            stats: res.stats,
            overflow_refs: res.overflowRefs.slice(0, 40),
            preview_alerts: preview.alerts.slice(0, 30),
            empty_zones: preview.emptyZones,
          },
        };
      }
      case 'silk.auto_annotations': {
        const brief = workspaceDir ? readPcbBrief(workspaceDir) : null;
        const res = buildAutoAnnotationsSilkPatch(scene, {
          brief,
          ...(typeof params.include_pin_labels === 'boolean' ? { includePinLabels: params.include_pin_labels } : {}),
          ...(typeof params.include_interactive_labels === 'boolean'
            ? { includeInteractiveLabels: params.include_interactive_labels }
            : {}),
          ...(typeof params.include_nameplate === 'boolean' ? { includeNameplate: params.include_nameplate } : {}),
          ...(typeof params.board_title === 'string' ? { boardTitle: params.board_title } : {}),
          ...(typeof params.revision === 'string' ? { revision: params.revision } : {}),
          ...(typeof params.date_text === 'string' ? { dateText: params.date_text } : {}),
          ...(params.nameplate_side === 'top' || params.nameplate_side === 'bottom' || params.nameplate_side === 'auto'
            ? { nameplateSide: params.nameplate_side }
            : {}),
          ...(typeof params.use_reverse_bars === 'boolean' ? { useReverseBars: params.use_reverse_bars } : {}),
          ...(typeof params.pin_label_font_size_mm === 'number' ? { pinLabelFontSizeMm: params.pin_label_font_size_mm } : {}),
          ...(typeof params.nameplate_font_size_mm === 'number'
            ? { nameplateFontSizeMm: params.nameplate_font_size_mm }
            : {}),
          ...(Array.isArray(params.replace_managed_text_ids)
            ? { replaceManagedTextIds: (params.replace_managed_text_ids as unknown[]).map(String) }
            : {}),
          ...(Array.isArray(params.replace_managed_polyline_ids)
            ? { replaceManagedPolylineIds: (params.replace_managed_polyline_ids as unknown[]).map(String) }
            : {}),
        });
        const preview = await renderSilkscreenPreviewPng(scene, res.patch, {
          side: 'both',
          title: `SILK · AUTO ANNOTATIONS (${res.stats.pinLabels} pins / ${res.stats.nameplateTexts} nameplate)`,
        });
        return {
          resultKind: 'patch',
          patch: res.patch,
          previewPngBase64: preview.pngBase64,
          meta: {
            stats: res.stats,
            nameplate_rect: res.nameplateRect,
            empty_zones: res.emptyZones,
            warnings: res.warnings,
            preview_alerts: preview.alerts.slice(0, 30),
          },
        };
      }
      case 'silk.draw_svg': {
        let svgText = typeof params.svg === 'string' ? params.svg : '';
        if (!svgText.trim() && typeof params.svg_file === 'string' && params.svg_file.trim()) {
          if (!workspaceDir) throw new Error('silk.draw_svg 读取 svg_file 需要有效工作区目录');
          const rel = params.svg_file.trim();
          const full = path.resolve(workspaceDir, rel);
          const wsRoot = path.resolve(workspaceDir);
          if (!full.toLowerCase().startsWith(wsRoot.toLowerCase() + path.sep) && full.toLowerCase() !== wsRoot.toLowerCase()) {
            throw new Error(`路径越界拦截：svg_file 必须位于当前工程工作区内 (${rel})`);
          }
          if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
            throw new Error(`未找到 SVG 文件：${rel}`);
          }
          svgText = fs.readFileSync(full, 'utf8');
        }
        const compiled = await compileSvgToSilkPatch(scene, {
          svg: svgText,
          ...(params.side === 'top' || params.side === 'bottom' || params.side === 'auto' ? { side: params.side } : {}),
          ...(params.mode === 'vector' || params.mode === 'color_image' ? { mode: params.mode } : {}),
          ...(typeof params.x_mm === 'number' && Number.isFinite(params.x_mm) ? { xMm: params.x_mm } : {}),
          ...(typeof params.y_mm === 'number' && Number.isFinite(params.y_mm) ? { yMm: params.y_mm } : {}),
          ...(typeof params.width_mm === 'number' && Number.isFinite(params.width_mm) ? { widthMm: params.width_mm } : {}),
          ...(typeof params.height_mm === 'number' && Number.isFinite(params.height_mm) ? { heightMm: params.height_mm } : {}),
          ...(typeof params.rotation_deg === 'number' && Number.isFinite(params.rotation_deg)
            ? { rotationDeg: params.rotation_deg }
            : {}),
          ...(typeof params.min_stroke_width_mm === 'number' && Number.isFinite(params.min_stroke_width_mm)
            ? { minStrokeWidthMm: params.min_stroke_width_mm }
            : {}),
          ...(typeof params.max_primitives === 'number' && Number.isFinite(params.max_primitives)
            ? { maxPrimitives: params.max_primitives }
            : {}),
          ...(typeof params.tag === 'string' && params.tag.trim() ? { tag: params.tag.trim() } : {}),
        });
        const preview = await renderSilkscreenPreviewPng(scene, compiled.patch, {
          side: compiled.side,
          title: `SILK · SVG (${compiled.mode} · ${compiled.side.toUpperCase()} · ${compiled.stats.polylines}L/${compiled.stats.fills}F)`,
        });
        return {
          resultKind: 'patch',
          patch: compiled.patch,
          previewPngBase64: preview.pngBase64,
          meta: {
            side: compiled.side,
            layer: compiled.layer,
            mode: compiled.mode,
            target_box_mm: compiled.targetBoxMm,
            stats: compiled.stats,
            collisions: compiled.collisions,
            used_empty_rect: compiled.usedEmptyRect,
            warnings: compiled.warnings,
            preview_alerts: preview.alerts.slice(0, 30),
          },
        };
      }
      case 'silk.annotate': {
        const resolveSilkLayer = (rec: Record<string, unknown>): PcbSilkLayerId => {
          const l = Number(rec.layer);
          if (l === 3 || l === 4 || l === 9 || l === 10 || l === 13) return l;
          return rec.side === 'bottom' ? 4 : 3;
        };
        const moveDesignators: PcbDesignatorMoveOp[] = [];
        for (const raw of Array.isArray(params.move_designators) ? (params.move_designators as Record<string, unknown>[]) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const ref = String(raw.ref ?? '').trim();
          const xMm = Number(raw.x_mm ?? raw.xMm);
          const yMm = Number(raw.y_mm ?? raw.yMm);
          if (!ref || !Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
          const lyr = Number(raw.layer);
          moveDesignators.push({
            ref,
            xMm,
            yMm,
            ...(typeof (raw.rotation_deg ?? raw.rotationDeg) === 'number'
              ? { rotationDeg: Number(raw.rotation_deg ?? raw.rotationDeg) }
              : {}),
            ...(typeof (raw.font_size_mm ?? raw.fontSizeMm) === 'number'
              ? { fontSizeMm: Number(raw.font_size_mm ?? raw.fontSizeMm) }
              : {}),
            ...(typeof (raw.line_width_mm ?? raw.lineWidthMm) === 'number'
              ? { lineWidthMm: Number(raw.line_width_mm ?? raw.lineWidthMm) }
              : {}),
            ...(typeof (raw.align_mode ?? raw.alignMode) === 'number'
              ? { alignMode: Number(raw.align_mode ?? raw.alignMode) }
              : { alignMode: 5 }),
            ...(typeof raw.mirror === 'boolean' ? { mirror: raw.mirror } : {}),
            ...(typeof raw.visible === 'boolean' ? { visible: raw.visible } : {}),
            ...(lyr === 3 || lyr === 4 || lyr === 9 || lyr === 10 ? { layer: lyr } : {}),
          });
        }
        const addSilkTexts: PcbSilkTextAddOp[] = [];
        for (const raw of Array.isArray(params.add_texts) ? (params.add_texts as Record<string, unknown>[]) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const text = String(raw.text ?? '').trim();
          const xMm = Number(raw.x_mm ?? raw.xMm);
          const yMm = Number(raw.y_mm ?? raw.yMm);
          if (!text || !Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
          const layer = resolveSilkLayer(raw);
          addSilkTexts.push({
            layer,
            xMm,
            yMm,
            text,
            fontSizeMm: Number(raw.font_size_mm ?? raw.fontSizeMm ?? 1.0),
            lineWidthMm: Math.max(0.15, Number(raw.line_width_mm ?? raw.lineWidthMm ?? 0.15)),
            rotationDeg: Number(raw.rotation_deg ?? raw.rotationDeg ?? 0),
            alignMode: Number(raw.align_mode ?? raw.alignMode ?? 5),
            // EasyEDA Pro Layer 4 natively mirrors bottom silkscreen when `mirror = false`
            mirror: typeof raw.mirror === 'boolean' ? raw.mirror : false,
            ...(raw.reverse === true ? { reverse: true } : {}),
            ...(typeof (raw.expansion_mm ?? raw.expansionMm) === 'number'
              ? { expansionMm: Number(raw.expansion_mm ?? raw.expansionMm) }
              : {}),
            ...(typeof (raw.font_family ?? raw.fontFamily) === 'string'
              ? { fontFamily: String(raw.font_family ?? raw.fontFamily) }
              : {}),
            ...(typeof raw.tag === 'string' ? { tag: raw.tag } : {}),
          });
        }
        const modifySilkTexts: PcbSilkTextModifyOp[] = [];
        for (const raw of Array.isArray(params.modify_texts) ? (params.modify_texts as Record<string, unknown>[]) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const id = String(raw.id ?? '').trim();
          if (!id) continue;
          const lyr = Number(raw.layer);
          modifySilkTexts.push({
            id,
            ...(lyr === 3 || lyr === 4 || lyr === 9 || lyr === 10 || lyr === 13 ? { layer: lyr } : {}),
            ...(typeof (raw.x_mm ?? raw.xMm) === 'number' ? { xMm: Number(raw.x_mm ?? raw.xMm) } : {}),
            ...(typeof (raw.y_mm ?? raw.yMm) === 'number' ? { yMm: Number(raw.y_mm ?? raw.yMm) } : {}),
            ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
            ...(typeof (raw.font_size_mm ?? raw.fontSizeMm) === 'number'
              ? { fontSizeMm: Number(raw.font_size_mm ?? raw.fontSizeMm) }
              : {}),
            ...(typeof (raw.line_width_mm ?? raw.lineWidthMm) === 'number'
              ? { lineWidthMm: Number(raw.line_width_mm ?? raw.lineWidthMm) }
              : {}),
            ...(typeof (raw.rotation_deg ?? raw.rotationDeg) === 'number'
              ? { rotationDeg: Number(raw.rotation_deg ?? raw.rotationDeg) }
              : {}),
            ...(typeof (raw.align_mode ?? raw.alignMode) === 'number'
              ? { alignMode: Number(raw.align_mode ?? raw.alignMode) }
              : {}),
            ...(typeof raw.mirror === 'boolean' ? { mirror: raw.mirror } : {}),
            ...(typeof raw.reverse === 'boolean' ? { reverse: raw.reverse } : {}),
            ...(typeof (raw.expansion_mm ?? raw.expansionMm) === 'number'
              ? { expansionMm: Number(raw.expansion_mm ?? raw.expansionMm) }
              : {}),
            ...(typeof (raw.font_family ?? raw.fontFamily) === 'string'
              ? { fontFamily: String(raw.font_family ?? raw.fontFamily) }
              : {}),
          });
        }
        const addSilkPolylines: PcbSilkPolylineAddOp[] = [];
        for (const raw of Array.isArray(params.add_polylines) ? (params.add_polylines as Record<string, unknown>[]) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const ptsRaw = (raw.points_mm ?? raw.pointsMm) as unknown;
          if (!Array.isArray(ptsRaw) || ptsRaw.length < 2) continue;
          const pointsMm = ptsRaw
            .filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
            .map<[number, number]>((p) => [Number(p[0]), Number(p[1])]);
          if (pointsMm.length < 2) continue;
          addSilkPolylines.push({
            layer: resolveSilkLayer(raw),
            pointsMm,
            closed: raw.closed === true,
            lineWidthMm: Math.max(0.15, Number(raw.line_width_mm ?? raw.lineWidthMm ?? 0.15)),
            ...(typeof raw.tag === 'string' ? { tag: raw.tag } : {}),
          });
        }
        const addSilkFills: PcbSilkFillAddOp[] = [];
        for (const raw of Array.isArray(params.add_fills) ? (params.add_fills as Record<string, unknown>[]) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const polysRaw = (raw.polygons_mm ?? raw.polygonsMm) as unknown;
          if (!Array.isArray(polysRaw) || polysRaw.length === 0) continue;
          const polygonsMm: Array<Array<[number, number]>> = [];
          for (const ring of polysRaw) {
            if (!Array.isArray(ring) || ring.length < 3) continue;
            const pts = ring
              .filter((p): p is [number, number] => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
              .map<[number, number]>((p) => [Number(p[0]), Number(p[1])]);
            if (pts.length >= 3) polygonsMm.push(pts);
          }
          if (polygonsMm.length === 0) continue;
          addSilkFills.push({
            layer: resolveSilkLayer(raw),
            polygonsMm,
            lineWidthMm: Math.max(0.15, Number(raw.line_width_mm ?? raw.lineWidthMm ?? 0.15)),
            ...(typeof raw.tag === 'string' ? { tag: raw.tag } : {}),
          });
        }
        const addSilkObjects: PcbSilkObjectAddOp[] = [];
        for (const raw of Array.isArray(params.add_objects) ? (params.add_objects as Record<string, unknown>[]) : []) {
          if (!raw || typeof raw !== 'object') continue;
          let dataUri = typeof (raw.data_uri ?? raw.dataUri) === 'string' ? String(raw.data_uri ?? raw.dataUri).trim() : '';
          if (!dataUri && typeof (raw.image_file ?? raw.imageFile) === 'string') {
            if (!workspaceDir) throw new Error('silk.annotate 读取 image_file 需要有效工作区目录');
            const rel = String(raw.image_file ?? raw.imageFile).trim();
            const full = path.resolve(workspaceDir, rel);
            const wsRoot = path.resolve(workspaceDir);
            if (!full.toLowerCase().startsWith(wsRoot.toLowerCase() + path.sep)) {
              throw new Error(`路径越界拦截：image_file 必须位于当前工程工作区内 (${rel})`);
            }
            const ext = path.extname(full).toLowerCase();
            const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
            dataUri = `data:${mime};base64,${fs.readFileSync(full).toString('base64')}`;
          }
          const topLeftXMm = Number(raw.top_left_x_mm ?? raw.topLeftXMm);
          const topLeftYMm = Number(raw.top_left_y_mm ?? raw.topLeftYMm);
          const widthMm = Number(raw.width_mm ?? raw.widthMm);
          const heightMm = Number(raw.height_mm ?? raw.heightMm);
          if (!dataUri || ![topLeftXMm, topLeftYMm, widthMm, heightMm].every(Number.isFinite)) continue;
          const lyrRaw = Number(raw.layer);
          const layer: 3 | 4 | 13 = lyrRaw === 4 || lyrRaw === 13 ? lyrRaw : raw.side === 'bottom' ? 4 : 3;
          addSilkObjects.push({
            layer,
            topLeftXMm,
            topLeftYMm,
            widthMm,
            heightMm,
            rotationDeg: Number(raw.rotation_deg ?? raw.rotationDeg ?? 0),
            // EasyEDA Pro Layer 4 natively mirrors bottom objects when `mirror = false`
            mirror: typeof raw.mirror === 'boolean' ? raw.mirror : false,
            dataUri,
            fileName: String(raw.file_name ?? raw.fileName ?? 'silk_img.png'),
          });
        }
        const deleteSilkTextIds = Array.isArray(params.delete_text_ids)
          ? (params.delete_text_ids as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
          : [];
        const deleteSilkPolylineIds = Array.isArray(params.delete_polyline_ids)
          ? (params.delete_polyline_ids as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
          : [];
        const deleteSilkFillIds = Array.isArray(params.delete_fill_ids)
          ? (params.delete_fill_ids as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
          : [];
        const deleteSilkObjectIds = Array.isArray(params.delete_object_ids)
          ? (params.delete_object_ids as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
          : [];

        const patch: PcbPatch = {
          label: 'silk-annotate',
          source: 'library_tool',
          ...(moveDesignators.length ? { moveDesignators } : {}),
          ...(addSilkTexts.length ? { addSilkTexts } : {}),
          ...(modifySilkTexts.length ? { modifySilkTexts } : {}),
          ...(deleteSilkTextIds.length ? { deleteSilkTextIds } : {}),
          ...(addSilkPolylines.length ? { addSilkPolylines } : {}),
          ...(deleteSilkPolylineIds.length ? { deleteSilkPolylineIds } : {}),
          ...(addSilkFills.length ? { addSilkFills } : {}),
          ...(deleteSilkFillIds.length ? { deleteSilkFillIds } : {}),
          ...(addSilkObjects.length ? { addSilkObjects } : {}),
          ...(deleteSilkObjectIds.length ? { deleteSilkObjectIds } : {}),
        };
        const preview = await renderSilkscreenPreviewPng(scene, patch, {
          side: 'both',
          title: 'SILK · ANNOTATE',
        });
        return {
          resultKind: 'patch',
          patch,
          previewPngBase64: preview.pngBase64,
          meta: {
            preview_alerts: preview.alerts.slice(0, 30),
            empty_zones: preview.emptyZones,
          },
        };
      }
      case 'silk.preview': {
        const zoomRaw =
          params.zoom_region_mm && typeof params.zoom_region_mm === 'object' && !Array.isArray(params.zoom_region_mm)
            ? (params.zoom_region_mm as Record<string, unknown>)
            : null;
        const zoomRegionMm =
          zoomRaw &&
          Number.isFinite(Number(zoomRaw.min_x ?? zoomRaw.minX)) &&
          Number.isFinite(Number(zoomRaw.min_y ?? zoomRaw.minY)) &&
          Number.isFinite(Number(zoomRaw.max_x ?? zoomRaw.maxX)) &&
          Number.isFinite(Number(zoomRaw.max_y ?? zoomRaw.maxY))
            ? {
                min_x: Number(zoomRaw.min_x ?? zoomRaw.minX),
                min_y: Number(zoomRaw.min_y ?? zoomRaw.minY),
                max_x: Number(zoomRaw.max_x ?? zoomRaw.maxX),
                max_y: Number(zoomRaw.max_y ?? zoomRaw.maxY),
              }
            : undefined;
        const preview = await renderSilkscreenPreviewPng(scene, undefined, {
          side: params.side === 'top' || params.side === 'bottom' ? params.side : 'both',
          ...(zoomRegionMm ? { zoomRegionMm } : {}),
          showEmptyZones: params.show_empty_zones !== false,
        });
        const now = new Date();
        const currentDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const currentYearMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        return {
          resultKind: 'analyze',
          previewPngBase64: preview.pngBase64,
          analysis: {
            current_date: currentDate,
            current_year_month: currentYearMonth,
            counts: preview.counts,
            empty_zones: preview.emptyZones,
            alerts: preview.alerts.slice(0, 40),
          },
        };
      }
      case 'analyze.diagnose_bus': {
        const lanes = Array.isArray(params.lanes) ? (params.lanes as BusLaneInput[]) : [];
        if (lanes.length === 0) throw new Error('analyze.diagnose_bus 缺少非空 lanes[]');
        const rawLayers = Array.isArray(params.available_layers)
          ? (params.available_layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 64)
          : undefined;
        const layers = resolveDefaultRoutingLayers(scene, {
          ...(rawLayers?.length ? { requestedLayers: rawLayers } : {}),
        });
        const diag = await diagnoseBusWindowWithRustWorker(lanes, layers);
        return { resultKind: 'analyze', analysis: diag };
      }
      case 'analyze.micro_judge': {
        // Support auditing a staged patch (`staged_id`), a saved block (`block_id`), OR live PCB refs!
        const stagedIdParam = typeof params.staged_id === 'string' ? params.staged_id.trim() : '';
        const blockIdParam = typeof params.block_id === 'string' ? params.block_id.trim() : '';
        const judgeMode: 'balanced' | 'copper' = params.judge_mode === 'copper' ? 'copper' : 'balanced';

        if (blockIdParam) {
          const blk = loadAllBlocks(workspaceDir).find(
            (b) => normalizeIdMapKey(b.blockId) === normalizeIdMapKey(blockIdParam),
          );
          if (!blk) throw new Error(`analyze.micro_judge 未找到模块拼块：${blockIdParam}`);
          const scored = await scoreAndAutoPolishModuleBlock(scene, blk, { judgeMode, autoPolish: false, netMeta });
          const av = scored.block.variants.find((v) => v.variantId === scored.block.activeVariantId) ?? scored.block.variants[0];
          return {
            resultKind: 'analyze',
            analysis: {
              source: 'module_block',
              block_id: blk.blockId,
              judge_score: av?.judgeScore ?? null,
              alert_count: av?.judgeAlertCount ?? 0,
              summary: av?.judgeSummary ?? 'unavailable',
              alerts: av?.judgeAlerts ?? [],
            },
          };
        }

        if (stagedIdParam) {
          const staged = loadStagedPatch(workspaceDir, stagedIdParam);
          if (!staged) throw new Error(`analyze.micro_judge 未找到暂存单：${stagedIdParam}`);
          const blocksToEval: ModuleBlock[] = (staged.placed_blocks ?? []).map((pb) => ({
            blockId: pb.blockId,
            strategy: 'staged',
            refs: pb.partsWorld.map((p) => p.ref),
            activeVariantId: pb.variantId,
            variants: [
              {
                variantId: pb.variantId,
                label: 'staged',
                collisionRects: pb.collisionRects,
                aabb: pb.aabb,
                realAreaMm2: pb.realAreaMm2,
                fillRatio: pb.fillRatio,
                ports: [],
                partsRel: pb.partsWorld.map((pw) => ({
                  ref: pw.ref,
                  xMm: pw.xMm,
                  yMm: pw.yMm,
                  rotationDeg: pw.rotationDeg,
                  layer: pw.layer,
                  localBoundsMm: pb.aabb,
                })),
                intraBlockCollisions: 0,
              },
            ],
            createdAt: staged.created_at,
          }));
          const results: Array<Record<string, unknown>> = [];
          for (const blk of blocksToEval) {
            if (refs.length > 0 && !blk.refs.some((r) => refs.some((q) => normalizeRefKey(q) === normalizeRefKey(r)))) {
              continue;
            }
            const scored = await scoreAndAutoPolishModuleBlock(scene, blk, { judgeMode, autoPolish: false, netMeta });
            const av = scored.block.variants[0];
            results.push({
              block_id: blk.blockId,
              judge_score: av?.judgeScore ?? null,
              alert_count: av?.judgeAlertCount ?? 0,
              alerts: av?.judgeAlerts ?? [],
            });
          }
          return { resultKind: 'analyze', analysis: { source: 'staged_patch', staged_id: stagedIdParam, blocks: results } };
        }

        const scopedParts =
          refs.length > 0
            ? scene.parts.filter((p) => refs.some((r) => normalizeRefKey(r) === normalizeRefKey(p.ref)))
            : scene.parts;
        if (scopedParts.length === 0) throw new Error('当前快照无可用器件供 Micro-Judge 诊断');
        // Prefer IC / highest pin-count anchor instead of arbitrary first part
        const anchor = scopedParts
          .slice()
          .sort((a, b) => {
            const icA = /^(U|IC|MCU|DSP|FPGA)\d/i.test(a.ref) ? 1 : 0;
            const icB = /^(U|IC|MCU|DSP|FPGA)\d/i.test(b.ref) ? 1 : 0;
            if (icA !== icB) return icB - icA;
            return b.pins.length - a.pins.length;
          })[0];
        const scopedScene: Scene =
          refs.length > 0 ? { ...scene, selected: scopedParts.map((p) => p.id) } : scene;
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const evaluated = await evaluateProposalWithMicroJudge(
          scopedScene,
          { anchor: anchor.id, moves: [], skipped: [] },
          {
            judgeMode,
            moduleScope: { anchorRef: anchor.ref, refs: scopedParts.map((p) => p.ref) },
            constraints,
          },
        );
        return { resultKind: 'analyze', analysis: evaluated?.report ?? { status: 'unavailable' } };
      }
      case 'analyze.bottleneck': {
        const targetNet = typeof params.net === 'string' ? params.net.trim() : '';
        if (!targetNet) {
          throw new Error('analyze.bottleneck 缺少必填参数 net');
        }
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const rule = resolveNetRoutingRule(targetNet, { constraints });
        const diag = analyzeNetBottleneck(scene, {
          net: targetNet,
          requiredClearanceMm:
            typeof params.required_clearance_mm === 'number' && Number.isFinite(params.required_clearance_mm)
              ? params.required_clearance_mm
              : rule.clearanceMm,
          minDrcClearanceMm:
            typeof params.min_drc_clearance_mm === 'number' && Number.isFinite(params.min_drc_clearance_mm)
              ? params.min_drc_clearance_mm
              : 0.15,
          trackWidthMm:
            typeof params.track_width_mm === 'number' && Number.isFinite(params.track_width_mm)
              ? params.track_width_mm
              : rule.widthMm,
          viaDiameterMm:
            typeof params.via_diameter_mm === 'number' && Number.isFinite(params.via_diameter_mm)
              ? params.via_diameter_mm
              : rule.viaDiameterMm,
          ...(typeof params.grid_step_mm === 'number' && Number.isFinite(params.grid_step_mm)
            ? { gridStepMm: params.grid_step_mm }
            : {}),
        });
        return { resultKind: 'analyze', analysis: diag };
      }
      default:
        throw new Error(`未知内置工具 builtin_key: ${builtinKey}`);
    }
  }

  /**
   * Stage 1 entrypoint: build, reshape, or nudge a single non-rectangular `ModuleBlock`.
   * - Auto-infers optimal strategy when omitted (`inferBlockStrategy`).
   * - Supports lightweight `nudges[]` directly on an existing block without script rewrites.
   * - Automatically runs full-block `Micro-Judge` + 1-round deterministic Auto-Polish.
   * - Renders a crisp multimodal semantic color-block PNG (`preview_png_base64`).
   */
  async function buildBlock(req: {
    block_id: string;
    refs?: string[];
    strategy?: string;
    script?: string;
    nudges?: BlockPartNudge[];
    select_variant?: string;
    auto_polish?: boolean;
    allow_bottom_flip?: boolean;
    default_layer?: 1 | 2;
    title?: string;
    anchor_ref?: string;
    edge_preference?: CardinalSide | null;
    domain?: ModuleBlock['domain'];
    heat_weight?: number;
    pinned_world_pos_mm?: ModuleBlock['pinnedWorldPosMm'];
    neighbor_block_ids?: string[];
    params?: Record<string, unknown>;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }) {
    const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: true });
    const blockId = assertValidBlockId(req.block_id);
    const netMeta = projectNetMetaFromBrief(req.workspaceDir);
    const existingBlock =
      loadAllBlocks(req.workspaceDir).find((b) => normalizeIdMapKey(b.blockId) === normalizeIdMapKey(blockId)) ?? null;

    // Resolve refs: explicit refs, existing block refs, or look up module from pcb-brief.yaml
    const explicitRefs = Array.isArray(req.refs) ? req.refs.filter((r) => typeof r === 'string' && r.trim()) : [];
    let refs = explicitRefs.slice();
    if (refs.length === 0 && existingBlock?.refs?.length) {
      refs = existingBlock.refs;
    }
    if (refs.length === 0 && req.workspaceDir) {
      const brief = readPcbBrief(req.workspaceDir);
      const foundMod = brief?.modules?.find(
        (m) => m.id.toLowerCase() === blockId.toLowerCase() || m.name.toLowerCase() === blockId.toLowerCase(),
      );
      if (foundMod?.refs?.length) refs = foundMod.refs;
    }

    let block: ModuleBlock;
    let inferredStrategy: string | undefined;

    const hasMetadataOnlyUpdate =
      Boolean(existingBlock) &&
      !req.script?.trim() &&
      !req.strategy?.trim() &&
      explicitRefs.length === 0 &&
      !(Array.isArray(req.nudges) && req.nudges.length > 0) &&
      !req.select_variant &&
      req.default_layer === undefined &&
      req.allow_bottom_flip === undefined &&
      (req.pinned_world_pos_mm !== undefined ||
        req.edge_preference !== undefined ||
        req.domain !== undefined ||
        req.heat_weight !== undefined ||
        req.title !== undefined ||
        req.anchor_ref !== undefined);

    if (hasMetadataOnlyUpdate && existingBlock) {
      // Preserve hand-tuned/nudged layout when updating pinned pose or metadata only!
      block = { ...existingBlock, createdAt: new Date().toISOString() };
    } else if (
      existingBlock &&
      !req.script?.trim() &&
      !req.strategy?.trim() &&
      req.allow_bottom_flip === undefined &&
      (req.select_variant || (Array.isArray(req.nudges) && req.nudges.length > 0) || req.default_layer !== undefined)
    ) {
      // Compose select_variant FIRST, then default_layer flip, then explicit nudges cleanly!
      block = existingBlock;
      if (req.select_variant) {
        const foundVar = block.variants.find((v) => v.variantId === req.select_variant);
        if (!foundVar) {
          throw new Error(
            `ModuleBlock ${blockId} 未找到变体 "${req.select_variant}"（可用：${block.variants.map((v) => v.variantId).join(', ')}）`,
          );
        }
        block = { ...block, activeVariantId: foundVar.variantId, createdAt: new Date().toISOString() };
      }
      if (req.default_layer === 1 || req.default_layer === 2) {
        block = flipBlockSmdToLayer(scene, block, req.default_layer, netMeta);
      }
      if (Array.isArray(req.nudges) && req.nudges.length > 0) {
        block = applyNudgesToModuleBlock(scene, block, req.nudges, netMeta);
      }
    } else if (req.script?.trim()) {
      const sb = await executePcbSandboxScript({
        scriptSource: req.script,
        scene,
        lockedRefs: getLockedRefs(scene, req.workspaceDir),
        params: { ...(req.params ?? {}), block_id: blockId, refs },
      });
      if (!sb.ok || !sb.blockDraft) {
        throw new Error(sb.error ?? '沙盒脚本未返回有效 ModuleBlock 草稿');
      }
      block = buildBlockFromSandboxDraft({
        scene,
        blockId,
        strategy: req.strategy ?? 'ephemeral_script',
        draft: sb.blockDraft,
        title: req.title,
        anchorRef: req.anchor_ref,
        edgePreference: req.edge_preference,
        domain: req.domain,
        netMeta,
      });
    } else {
      const rawStrat = req.strategy?.trim();
      const SHORT_BLOCK_STRATS = new Set([
        'ic_star_micro',
        'passive_array',
        'power_loop',
        'edge_connector_bank',
        'circular_array',
      ]);
      const strategy = rawStrat
        ? SHORT_BLOCK_STRATS.has(rawStrat)
          ? `block.${rawStrat}`
          : rawStrat
        : (() => {
            const auto = inferBlockStrategy(scene, refs, req.anchor_ref);
            inferredStrategy = auto;
            return auto;
          })();
      const runtime = toolStore.getRuntimeL3(strategy);
      if (!runtime) {
        throw new Error(`未在 PCB 脚本工具库中找到成块工具：${strategy}（请先用 eda_pcb_tool_search 检索）`);
      }
      if (runtime.disabled) {
        throw new Error(`PCB 脚本工具库工具 ${strategy} 已被禁用`);
      }
      if (runtime.kind !== 'block') {
        throw new Error(`工具 ${strategy} 类型为 "${runtime.kind}"，不是成块工具 (kind="block")`);
      }
      if (runtime.source === 'script' && runtime.script_source) {
        const sb = await executePcbSandboxScript({
          scriptSource: runtime.script_source,
          scene,
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
          params: { ...(req.params ?? {}), block_id: blockId, refs },
        });
        toolStore.recordUsage(strategy, Boolean(sb.ok && sb.blockDraft));
        if (!sb.ok || !sb.blockDraft) {
          throw new Error(sb.error ?? `PCB 脚本工具库脚本工具 ${strategy} 未返回有效 ModuleBlock`);
        }
        block = buildBlockFromSandboxDraft({
          scene,
          blockId,
          strategy,
          draft: sb.blockDraft,
          title: req.title,
          anchorRef: req.anchor_ref,
          edgePreference: req.edge_preference,
          domain: req.domain,
          netMeta,
        });
      } else {
        const execParams: Record<string, unknown> = {
          ...(req.params ?? {}),
          block_id: blockId,
          refs,
          ...(req.title ? { title: req.title } : {}),
          ...(req.anchor_ref ? { anchor_ref: req.anchor_ref } : {}),
          ...(req.edge_preference ? { edge_preference: req.edge_preference } : {}),
          ...(typeof req.allow_bottom_flip === 'boolean' ? { allow_bottom_flip: req.allow_bottom_flip } : {}),
          ...(req.default_layer === 1 || req.default_layer === 2 ? { default_layer: req.default_layer } : {}),
        };
        try {
          const out = await executeBuiltinTool(runtime.builtin_key ?? strategy, scene, execParams, req.workspaceDir);
          if (!out.block) throw new Error(`工具 ${strategy} 未产出 ModuleBlock`);
          toolStore.recordUsage(strategy, true);
          block = out.block;
        } catch (err) {
          toolStore.recordUsage(strategy, false);
          throw err;
        }
      }
      if (req.select_variant) {
        const foundVar = block.variants.find((v) => v.variantId === req.select_variant);
        if (!foundVar) {
          throw new Error(
            `ModuleBlock ${blockId} 未找到变体 "${req.select_variant}"（可用：${block.variants.map((v) => v.variantId).join(', ')}）`,
          );
        }
        block = { ...block, activeVariantId: foundVar.variantId, createdAt: new Date().toISOString() };
      }
      if (req.default_layer === 1 || req.default_layer === 2) {
        block = flipBlockSmdToLayer(scene, block, req.default_layer, netMeta);
      }
      if (Array.isArray(req.nudges) && req.nudges.length > 0) {
        block = applyNudgesToModuleBlock(scene, block, req.nudges, netMeta);
      }
    }

    if (req.pinned_world_pos_mm !== undefined) {
      block = { ...block, pinnedWorldPosMm: req.pinned_world_pos_mm };
    }
    if (req.edge_preference !== undefined) {
      block = { ...block, edgePreference: req.edge_preference };
    }
    if (req.title !== undefined) {
      block = { ...block, title: req.title };
    }
    if (req.anchor_ref !== undefined) {
      block = { ...block, anchorRef: req.anchor_ref };
    }
    if (req.heat_weight !== undefined && Number.isFinite(req.heat_weight)) {
      block = { ...block, heatWeight: req.heat_weight };
    }
    if (req.domain) {
      block = { ...block, domain: req.domain };
    }

    const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;

    // Seamless full-block Micro-Judge objective audit (never silently rotates Agent/Micro poses unless auto_polish=true!)
    const judgeMode = req.params?.judge_mode === 'copper' ? 'copper' : 'balanced';
    const polished = await scoreAndAutoPolishModuleBlock(scene, block, {
      judgeMode,
      autoPolish: req.auto_polish === true,
      netMeta,
      constraints,
    });
    block = polished.block;

    // Millisecond Rust ROUTE3D sandbox preview routing (real pad sizes, NPTH holes, per-net copper widths)
    if (req.params?.preview_route !== false) {
      const activeIdx = Math.max(
        0,
        block.variants.findIndex((v) => v.variantId === block.activeVariantId),
      );
      const activeVar = block.variants[activeIdx];
      if (activeVar) {
        const previewExplicitLayers = Array.isArray(req.params?.layers)
          ? (req.params!.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
          : undefined;
        let neighborObstacles: BlockRectMm[] | undefined;
        if (Array.isArray(req.neighbor_block_ids) && req.neighbor_block_ids.length > 0 && block.pinnedWorldPosMm) {
          const allSaved = loadAllBlocks(req.workspaceDir);
          const ox = block.pinnedWorldPosMm.xMm;
          const oy = block.pinnedWorldPosMm.yMm;
          const nbRects: BlockRectMm[] = [];
          for (const nbId of req.neighbor_block_ids) {
            const nb = allSaved.find((b) => normalizeIdMapKey(b.blockId) === normalizeIdMapKey(nbId));
            if (!nb || !nb.pinnedWorldPosMm) continue;
            const nbVar = nb.variants.find((v) => v.variantId === nb.activeVariantId) ?? nb.variants[0];
            if (!nbVar) continue;
            const nbPlaced = transformBlockVariant(
              nb,
              nbVar,
              nb.pinnedWorldPosMm.xMm,
              nb.pinnedWorldPosMm.yMm,
              nb.pinnedWorldPosMm.rotationDeg ?? 0,
            );
            for (const rc of nbPlaced.collisionRects) {
              nbRects.push(translateRectMm(rc, -ox, -oy));
            }
          }
          if (nbRects.length > 0) neighborObstacles = nbRects;
        }
        const previewRoute = await runBlockPreviewRoute(scene, block, activeVar, {
          constraints,
          netWidthsMm: parseNumericMap(req.params?.net_widths_mm),
          netClearancesMm: parseNumericMap(req.params?.net_clearances_mm),
          ...(typeof req.params?.via_hole_mm === 'number' && Number.isFinite(req.params.via_hole_mm)
            ? { viaHoleMm: req.params.via_hole_mm }
            : {}),
          ...(typeof req.params?.via_diameter_mm === 'number' && Number.isFinite(req.params.via_diameter_mm)
            ? { viaDiameterMm: req.params.via_diameter_mm }
            : {}),
          netViaHolesMm: parseNumericMap(req.params?.net_via_holes_mm),
          netViaDiametersMm: parseNumericMap(req.params?.net_via_diameters_mm),
          allowVias: req.params?.allow_vias !== false,
          ...(previewExplicitLayers?.length ? { layers: previewExplicitLayers } : {}),
          ...(neighborObstacles?.length ? { neighborObstacles } : {}),
        });
        if (previewRoute) {
          const nextVariants = block.variants.slice();
          nextVariants[activeIdx] = attachPreviewRouteToVariant(activeVar, previewRoute);
          block = { ...block, variants: nextVariants };
        }
      }
    }

    const savedPath = saveBlock(req.workspaceDir, block);
    const lockedSet = args.patchService.resolveLockedRefs(scene, req.workspaceDir);
    const rendered = await renderLocalBlockColorPng({
      block,
      scene,
      lockedRefs: lockedSet,
    });

    return {
      ok: true,
      ...(inferredStrategy ? { inferred_strategy: inferredStrategy } : {}),
      ...(polished.autoPolishedRefs.length ? { auto_polished_refs: polished.autoPolishedRefs } : {}),
      block: summarizeBlock(block),
      saved_path: savedPath,
      ...(rendered
        ? {
            preview_png_base64: rendered.pngBase64,
            visual_legend: {
              width_px: rendered.widthPx,
              height_px: rendered.heightPx,
              nets: rendered.netLegend,
            },
          }
        : {}),
    };
  }

  /**
   * Stage 2 entrypoint: Macro Tetris interlocking packer over exact non-rectangular `ModuleBlock[]`.
   * - Seamless `Macro` ONNX warm-start + Lock Inpainting for pinned blocks + dual-style comparison.
   * - Automatically stages valid sandbox patches to `.eda-agent/pcb-staged/` for `pcb_review` landing.
   * - Renders crisp multimodal macro color-block PNG (`preview_png_base64`).
   */
  async function packBlocks(req: {
    block_ids?: string[];
    options?: BlockMacroPackOptions;
    zoom_region_mm?: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number };
    include_local_copper_visual?: boolean;
    apply?: boolean;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }): Promise<{
    ok: boolean;
    packed: Omit<BlockMacroPackResult, 'patch'>;
    diagnostics: {
      collisions: BlockMacroPackResult['collisionPairs'];
      board_violations: BlockMacroPackResult['boardViolationBlocks'];
      side_utilization: BlockMacroPackResult['sideUtilization'];
      displacements: BlockMacroPackResult['displacements'];
      inherited_copper_dropped: Array<{ blockId: string; net: string; reason: string }>;
    };
    patch_summary: ReturnType<typeof validatePcbPatchOffline>['summary'];
    validation_ok: boolean;
    validation_errors: string[];
    staged_id?: string;
    applied?: boolean;
    checkpoint_id?: string;
    canvas_result?: Record<string, unknown>;
    semantic_diff?: PcbSemanticDiff;
    preview_png_base64?: string;
    visual_legend?: {
      width_px: number;
      height_px: number;
      nets: ColorBlockRenderResult['netLegend'];
      blocks?: ColorBlockRenderResult['blockLegend'];
      collisions?: ColorBlockRenderResult['collisionLegend'];
      power_rails_summary?: string;
    };
    patch: PcbPatch;
  }> {
    const all = loadAllBlocks(req.workspaceDir);
    const chosen =
      req.block_ids && req.block_ids.length > 0
        ? req.block_ids
            .map((id) => all.find((b) => b.blockId === id))
            .filter((b): b is ModuleBlock => Boolean(b))
        : all;
    if (chosen.length === 0) {
      throw new Error('尚无已构建的 ModuleBlock：请先调用 eda_pcb_block_build 为各功能模块成块');
    }

    const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: req.apply !== true });
    const brief = req.workspaceDir ? readPcbBrief(req.workspaceDir) : null;
    const lockedRefs = getLockedRefs(scene, req.workspaceDir);
    let effectiveVirtualBoardMm = req.options?.virtualBoardMm;
    if (scene.outlineMissing && !effectiveVirtualBoardMm) {
      let totalBlockAreaMm2 = 0;
      for (const b of chosen) {
        const v = b.variants.find((x) => x.variantId === b.activeVariantId) ?? b.variants[0];
        if (v) {
          totalBlockAreaMm2 += Math.max(16, (v.aabb.maxX - v.aabb.minX) * (v.aabb.maxY - v.aabb.minY));
        }
      }
      const side = Math.max(40, Math.ceil((Math.sqrt(totalBlockAreaMm2 * 2.4) + 12) / 5) * 5);
      const wMm = Math.ceil((side * 1.2) / 5) * 5;
      const hMm = Math.ceil((side * 0.85) / 5) * 5;
      // Use EasyEDA's standard top-left (0, 0) -> -Y quadrant so preview coords match default eda_pcb_set_board_outline!
      effectiveVirtualBoardMm = { width: wMm, height: hMm, originX: 0, originY: -hMm };
    }
    const isVirtualPack = Boolean(effectiveVirtualBoardMm || scene.outlineMissing);
    const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;
    const packed = await packNonRectModuleBlocksWithMacroPrior(scene, chosen, {
      ...(req.options ?? {}),
      ...(effectiveVirtualBoardMm ? { virtualBoardMm: effectiveVirtualBoardMm } : {}),
      ...(constraints?.assembly_sides && !req.options?.assemblySides
        ? { assemblySides: constraints.assembly_sides }
        : {}),
      brief,
      constraints,
      lockedRefs,
    });
    const diagnostics = {
      collisions: packed.collisionPairs,
      board_violations: packed.boardViolationBlocks,
      side_utilization: packed.sideUtilization,
      displacements: packed.displacements,
      inherited_copper_dropped: packed.inheritedCopper?.droppedNets ?? [],
    };
    if (scene.outlineMissing) {
      packed.warnings.unshift(
        '实板尚未绘制板框（Layer 11 为空），本次已按虚拟试拼板框推演并给出 metrics.recommendedBoardMm；请先经 ask_user 与用户确认后调 eda_pcb_set_board_outline 画实板框，再重跑 eda_pcb_block_pack 生成待审 staged_id。',
      );
    }
    const validation = validatePcbPatchOffline(scene, packed.patch, {
      lockedRefs,
      enforceBoardContainment: !isVirtualPack,
      minClearanceMm: DEFAULT_CLEARANCE_MM,
    });

    const rendered = packed.boardInfo
      ? await renderMacroPackColorPng({
          boardBoundsNm: packed.boardInfo.boardBoundsNm,
          boardPolygonNm: packed.boardInfo.boardPolygonNm,
          boardHolesNm: packed.boardInfo.boardHolesNm,
          placedBlocks: packed.placedBlocks,
          staticObstacles: packed.boardInfo.staticObstacles,
          interBlockGapMm: req.options?.interBlockGapMm,
          edgeClearanceMm: req.options?.edgeClearanceMm,
          ...(req.zoom_region_mm ? { zoomRegionMm: req.zoom_region_mm } : {}),
          ...(typeof req.include_local_copper_visual === 'boolean'
            ? { includeLocalCopper: req.include_local_copper_visual }
            : {}),
          headerNote: packed.macroPrior
            ? `style=${packed.macroPrior.styleChosen}${packed.macroPrior.used ? ' (Macro ONNX)' : ''}`
            : undefined,
        })
      : null;

    let applied = false;
    let checkpointId: string | undefined;
    let canvasResult: Record<string, unknown> | undefined;
    let stagedId: string | undefined;

    if (req.apply === true) {
      if (!packed.ok || !validation.ok) {
        const { patch, ...restPacked } = packed;
        return {
          ok: false,
          packed: restPacked,
          diagnostics,
          patch_summary: validation.summary,
          validation_ok: validation.ok,
          validation_errors: validation.errors,
          applied: false,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                  blocks: rendered.blockLegend,
                  ...(rendered.collisionLegend?.length ? { collisions: rendered.collisionLegend } : {}),
                  ...(rendered.powerRailsSummary ? { power_rails_summary: rendered.powerRailsSummary } : {}),
                },
              }
            : {}),
          patch,
        };
      }
      const res = await args.patchService.applyPatch({
        patch: packed.patch,
        workspaceDir: req.workspaceDir,
        session: req.session,
        options: { minClearanceMm: 0.15 },
      });
      applied = res.ok;
      checkpointId = res.checkpointId;
      canvasResult = res.canvasResult;
      if (!res.ok) {
        const { patch, ...restPacked } = packed;
        return {
          ok: false,
          packed: restPacked,
          diagnostics,
          patch_summary: res.validation.summary,
          validation_ok: false,
          validation_errors: res.validation.errors,
          applied: false,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                  blocks: rendered.blockLegend,
                  ...(rendered.collisionLegend?.length ? { collisions: rendered.collisionLegend } : {}),
                  ...(rendered.powerRailsSummary ? { power_rails_summary: rendered.powerRailsSummary } : {}),
                },
              }
            : {}),
          patch,
        };
      }
    } else if (!isVirtualPack) {
      // Automatically stage real-board sandbox macro-pack result for `pcb_review` audit & landing
      // (Never pollute `.eda-agent/pcb-staged/` with `virtual_board_mm` or outline-less pre-outline estimates!)
      const staged = saveStagedPatch(req.workspaceDir, {
        source: 'block_pack',
        label: packed.patch.label ?? `block-pack-${chosen.length}`,
        scene_stamp: computeSceneStamp(scene, lockedRefs),
        validation_ok: packed.ok && validation.ok,
        validation_errors: validation.errors,
        patch_summary: validation.summary,
        patch: packed.patch,
        placed_blocks: packed.placedBlocks,
        macro_prior: packed.macroPrior,
      });
      stagedId = staged.staged_id;
    }

    const { patch, ...restPacked } = packed;
    return {
      ok: packed.ok && validation.ok,
      packed: restPacked,
      diagnostics,
      patch_summary: validation.summary,
      validation_ok: validation.ok,
      validation_errors: validation.errors,
      ...(stagedId ? { staged_id: stagedId } : {}),
      ...(req.apply === true
        ? {
            applied,
            checkpoint_id: checkpointId,
            canvas_result: canvasResult,
            ...(applied ? { semantic_diff: buildPatchSemanticDiff(scene, patch) } : {}),
          }
        : {}),
      ...(rendered
        ? {
            preview_png_base64: rendered.pngBase64,
            visual_legend: {
              width_px: rendered.widthPx,
              height_px: rendered.heightPx,
              nets: rendered.netLegend,
              blocks: rendered.blockLegend,
              ...(rendered.collisionLegend?.length ? { collisions: rendered.collisionLegend } : {}),
              ...(rendered.powerRailsSummary ? { power_rails_summary: rendered.powerRailsSummary } : {}),
            },
          }
        : {}),
      patch,
    };
  }

  function checkSchematicConsistencyForPatch(
    scene: Scene,
    patch: PcbPatch,
    workspaceDir?: string,
  ): {
    hasBrief: boolean;
    ok: boolean;
    errors: string[];
    warnings: string[];
    missingOnPcb: string[];
    placedDnpRefs: string[];
    unplacedActiveRefs: string[];
    orphanPcbRefs: string[];
    layoutGuidelinesCount: number;
  } {
    const brief = workspaceDir ? readPcbBrief(workspaceDir) : null;
    const errors: string[] = [];
    const warnings: string[] = [];
    const pcbByKey = new Map(scene.parts.map((p) => [normalizeRefKey(p.ref), p]));
    const movedRefSet = new Set((patch.moveParts ?? []).map((m) => normalizeRefKey(m.ref)));

    // Two-pass DNP + active ref collection so cross-module & top-level DNP is never leaked into active refs
    const briefDnpSet = new Set<string>();
    for (const r of brief?.dnp_refs ?? []) briefDnpSet.add(normalizeRefKey(r));
    const briefModules = brief?.modules ?? [];
    for (const mod of briefModules) {
      for (const r of mod.dnp_refs ?? []) briefDnpSet.add(normalizeRefKey(r));
    }
    const dnpSet = new Set<string>([...briefDnpSet]);
    for (const p of scene.parts) {
      if (p.addIntoBom === false) dnpSet.add(normalizeRefKey(p.ref));
    }
    const expectedActiveRefs = new Set<string>();
    const allBriefRefs = new Set<string>([...dnpSet]);
    for (const mod of briefModules) {
      for (const r of mod.refs ?? []) {
        const k = normalizeRefKey(r);
        allBriefRefs.add(k);
        if (!dnpSet.has(k)) expectedActiveRefs.add(k);
      }
      for (const r of mod.dnp_refs ?? []) allBriefRefs.add(normalizeRefKey(r));
    }

    if (!brief) {
      errors.push('缺少原理图交接简报 .eda-agent/pcb-brief.yaml，无法核验原理图↔实板一致性（请先由 audit 生成简报）');
    }

    const missingOnPcb: string[] = [];
    const unplacedActiveRefs: string[] = [];
    for (const rk of expectedActiveRefs) {
      if (!pcbByKey.has(rk)) missingOnPcb.push(rk);
      else if (movedRefSet.size > 0 && !movedRefSet.has(rk)) unplacedActiveRefs.push(rk);
    }
    if (missingOnPcb.length > 0) {
      errors.push(`原理图简报中有 ${missingOnPcb.length} 颗器件尚未导入到实板 PCB：${missingOnPcb.slice(0, 12).join(', ')}`);
    }
    if (unplacedActiveRefs.length > 0) {
      warnings.push(`沙箱方案尚未覆盖 ${unplacedActiveRefs.length} 颗活动器件（如锁定件或未成块件）：${unplacedActiveRefs.slice(0, 12).join(', ')}`);
    }

    // Catch phantom moved refs (not present on live PCB, e.g. add_into_pcb=false virtual parts or typos).
    // Real PCB-resident DNP footprints (addIntoBom=false, already imported with copper pads on PCB, e.g.
    // J2 backup CR2032, Y1/C15/C16 optional crystal, C28 NFC trim cap) ARE allowed to be placed cleanly
    // inside the board via moveParts — moveParts preserves their addIntoBom=false BOM exclusion untouched!
    const phantomRefs: string[] = [];
    const placedDnpRefs: string[] = [];
    const bomDriftDnpRefs: string[] = [];
    for (const m of patch.moveParts ?? []) {
      const k = normalizeRefKey(m.ref);
      const pcbPart = pcbByKey.get(k);
      if (!pcbPart) {
        phantomRefs.push(m.ref);
      } else if (dnpSet.has(k)) {
        placedDnpRefs.push(m.ref);
        if (briefDnpSet.has(k) && pcbPart.addIntoBom === true) {
          bomDriftDnpRefs.push(m.ref);
        }
      }
    }
    for (const d of patch.moveDesignators ?? []) {
      const k = normalizeRefKey(d.ref);
      if (!pcbByKey.has(k)) phantomRefs.push(d.ref);
    }
    if (phantomRefs.length > 0) {
      errors.push(`沙箱补丁引用了实板不存在的位号：${phantomRefs.slice(0, 10).join(', ')}`);
    }
    if (bomDriftDnpRefs.length > 0) {
      warnings.push(
        `以下原理图简报标记为 DNP 不焊的预留件在实板 PCB 上仍为 addIntoBom=true，请核对 BOM 不焊属性（正常允许板内摆焊盘）：${bomDriftDnpRefs.slice(0, 10).join(', ')}`,
      );
    }

    // Check copper net names against known PCB/brief nets
    const knownNets = new Set<string>();
    for (const p of scene.parts) {
      for (const pin of p.pins) {
        if (pin.net?.trim()) knownNets.add(pin.net.trim().toLowerCase());
      }
    }
    for (const n of brief?.nets ?? []) {
      if (n.name?.trim()) knownNets.add(n.name.trim().toLowerCase());
    }
    const unknownNets = new Set<string>();
    for (const tr of patch.addTracks ?? []) {
      if (tr.net && knownNets.size > 0 && !knownNets.has(tr.net.trim().toLowerCase())) unknownNets.add(tr.net);
    }
    for (const via of patch.addVias ?? []) {
      if (via.net && knownNets.size > 0 && !knownNets.has(via.net.trim().toLowerCase())) unknownNets.add(via.net);
    }
    for (const pour of patch.addPours ?? []) {
      if (pour.net && knownNets.size > 0 && !knownNets.has(pour.net.trim().toLowerCase())) unknownNets.add(pour.net);
    }
    if (unknownNets.size > 0) {
      errors.push(`沙箱补丁引用了未知网络名：${[...unknownNets].slice(0, 10).join(', ')}`);
    }

    // Flag orphan active PCB parts missing from brief
    const orphanPcbRefs: string[] = [];
    if (brief && allBriefRefs.size > 0) {
      for (const p of scene.parts) {
        if (p.addIntoBom === false) continue;
        const k = normalizeRefKey(p.ref);
        if (!allBriefRefs.has(k)) orphanPcbRefs.push(p.ref);
      }
      if (orphanPcbRefs.length > 0) {
        warnings.push(`实板存在 ${orphanPcbRefs.length} 颗未登记在 pcb-brief.yaml 中的器件：${orphanPcbRefs.slice(0, 10).join(', ')}`);
      }
    }

    return {
      hasBrief: Boolean(brief),
      ok: errors.length === 0,
      errors,
      warnings,
      missingOnPcb,
      placedDnpRefs,
      unplacedActiveRefs,
      orphanPcbRefs,
      layoutGuidelinesCount: briefModules.reduce((s, m) => s + (m.layout_guidelines?.length ?? 0), 0),
    };
  }

  /**
   * Stage 3 (`pcb_review`) Gatekeeper: cross-checks a staged sandbox patch against real
   * schematic brief (`pcb-brief.yaml` refs/DNP/nets/layout_guidelines), live PCB physical
   * bounds/locks/staleness, and full-board `Micro-Judge` on the STAGED poses (not stale disk blocks),
   * returning a multimodal review color-block PNG.
   */
  async function reviewStagedPatch(req: {
    staged_id?: string;
    zoom_region_mm?: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number };
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }): Promise<Record<string, unknown>> {
    const allStaged = listStagedPatches(req.workspaceDir);
    const pendingFirst = allStaged.find((s) => s.status === 'pending_review') ?? allStaged[0];
    const targetId = req.staged_id?.trim() || pendingFirst?.staged_id;
    if (!targetId) {
      return {
        ok: false,
        error: '当前工程没有待审的沙箱暂存方案（.eda-agent/pcb-staged/ 为空）',
      };
    }
    const staged = loadStagedPatch(req.workspaceDir, targetId);
    if (!staged) {
      return { ok: false, error: `未找到指定沙箱暂存单：${targetId}` };
    }

    const scene = await resolveScene(req.sceneOverride, req.session);
    const lockedRefs = getLockedRefs(scene, req.workspaceDir);
    const currentStamp = computeSceneStamp(scene, lockedRefs);
    const staleBoard = Boolean(staged.scene_stamp && staged.scene_stamp !== currentStamp);

    const val = validatePcbPatchOffline(scene, staged.patch, {
      lockedRefs,
      minClearanceMm: DEFAULT_CLEARANCE_MM,
    });
    const sch = checkSchematicConsistencyForPatch(scene, staged.patch, req.workspaceDir);
    if (staleBoard) {
      sch.warnings.push('自该沙箱方案暂存以来，实板板框/器件集合/锁定约束已发生变化，建议确认或重拼');
    }

    // Run full-board Micro-Judge directly on the STAGED patch poses (NEVER stale disk blocks!)
    const blockJudgeSummary: Array<{
      block_id: string;
      judge_score?: number;
      alert_count: number;
      alerts: Array<{ ref: string; code: string; hint: string }>;
    }> = [];
    let totalJudgeAlerts = 0;
    const netMeta = projectNetMetaFromBrief(req.workspaceDir);
    const stagedBlocksToEval: ModuleBlock[] = (staged.placed_blocks ?? []).map((pb) => ({
      blockId: pb.blockId,
      strategy: 'staged',
      refs: pb.partsWorld.map((p) => p.ref),
      activeVariantId: pb.variantId,
      variants: [
        {
          variantId: pb.variantId,
          label: 'staged',
          collisionRects: pb.collisionRects,
          aabb: pb.aabb,
          realAreaMm2: pb.realAreaMm2,
          fillRatio: pb.fillRatio,
          ports: [],
          partsRel: pb.partsWorld.map((pw) => ({
            ref: pw.ref,
            xMm: pw.xMm,
            yMm: pw.yMm,
            rotationDeg: pw.rotationDeg,
            layer: pw.layer,
            localBoundsMm: pb.aabb,
          })),
          intraBlockCollisions: 0,
        },
      ],
      createdAt: staged.created_at,
    }));

    for (const blk of stagedBlocksToEval) {
      const scored = await scoreAndAutoPolishModuleBlock(scene, blk, {
        autoPolish: false,
        netMeta,
      });
      const av = scored.block.variants[0];
      const alerts = av?.judgeAlerts ?? [];
      totalJudgeAlerts += alerts.length;
      blockJudgeSummary.push({
        block_id: blk.blockId,
        ...(av?.judgeScore !== undefined ? { judge_score: av.judgeScore } : {}),
        alert_count: alerts.length,
        alerts: alerts.slice(0, 5).map((a) => ({ ref: a.ref, code: a.code, hint: a.message })),
      });
    }

    // Render multimodal review PNG with static obstacles included
    let rendered: ColorBlockRenderResult | null = null;
    if (staged.placed_blocks && staged.placed_blocks.length > 0) {
      const owned = new Set<string>();
      for (const pb of staged.placed_blocks) {
        for (const pw of pb.partsWorld) owned.add(normalizeRefKey(pw.ref));
      }
      const staticObs = scene.parts
        .filter((p) => {
          if (owned.has(normalizeRefKey(p.ref))) return false;
          if (p.addIntoBom !== false) return true;
          // Show in-board electrical DNP footprints (real copper pads!) as static obstacles too
          return (
            p.pins.length > 0 &&
            p.bounds.maxXNm > scene.board.minXNm &&
            p.bounds.minXNm < scene.board.maxXNm &&
            p.bounds.maxYNm > scene.board.minYNm &&
            p.bounds.minYNm < scene.board.maxYNm
          );
        })
        .map((p) => ({
          minX: r4(p.bounds.minXNm / 1e6),
          minY: r4(p.bounds.minYNm / 1e6),
          maxX: r4(p.bounds.maxXNm / 1e6),
          maxY: r4(p.bounds.maxYNm / 1e6),
          ref: p.ref,
          layer: p.pins.some((pin) => pin.layer === 12 || pin.layer === 3) ? 3 : p.layer === 2 ? 2 : 1,
          kind: 'part' as const,
        }));
      rendered = await renderMacroPackColorPng({
        boardBoundsNm: scene.board,
        boardPolygonNm: scene.boardPolygon,
        boardHolesNm: scene.boardHoles,
        placedBlocks: staged.placed_blocks,
        staticObstacles: staticObs,
        interBlockGapMm: 1.0,
        edgeClearanceMm: 0.5,
        ...(req.zoom_region_mm ? { zoomRegionMm: req.zoom_region_mm } : {}),
        headerNote: `REVIEW ${staged.staged_id} (${staged.status})`,
      });
    }

    const readyToLand = val.ok && sch.ok && (staged.status === 'pending_review' || staged.status === 'superseded');
    return {
      ok: true,
      verdict: readyToLand ? 'pass' : 'fail',
      ready_to_land: readyToLand,
      staged_id: staged.staged_id,
      status: staged.status,
      stale_board: staleBoard,
      source: staged.source,
      label: staged.label,
      created_at: staged.created_at,
      patch_summary: val.summary,
      physical_validation: {
        ok: val.ok,
        errors: val.errors,
        warnings: val.warnings,
      },
      schematic_consistency: {
        has_brief: sch.hasBrief,
        ok: sch.ok,
        errors: sch.errors,
        warnings: sch.warnings,
        missing_on_pcb: sch.missingOnPcb,
        placed_dnp_refs: sch.placedDnpRefs,
        unplaced_active_refs: sch.unplacedActiveRefs,
        orphan_pcb_refs: sch.orphanPcbRefs,
        layout_guidelines_count: sch.layoutGuidelinesCount,
      },
      micro_judge_overview: {
        blocks_checked: blockJudgeSummary.length,
        total_alerts: totalJudgeAlerts,
        blocks: blockJudgeSummary,
      },
      ...(rendered
        ? {
            preview_png_base64: rendered.pngBase64,
            visual_legend: {
              width_px: rendered.widthPx,
              height_px: rendered.heightPx,
              nets: rendered.netLegend,
              blocks: rendered.blockLegend,
              ...(rendered.collisionLegend?.length ? { collisions: rendered.collisionLegend } : {}),
              ...(rendered.powerRailsSummary ? { power_rails_summary: rendered.powerRailsSummary } : {}),
            },
          }
        : {}),
    };
  }

  /**
   * Stage 3 (`pcb_review`) Gatekeeper: atomically land a reviewed staged patch onto the live PCB.
   * Rejects already-applied staged patches and enforces schematic/brief/DNP consistency before landing.
   */
  async function applyStagedPatch(req: {
    staged_id: string;
    workspaceDir?: string;
    session?: string;
    enforce_board_containment?: boolean;
    min_clearance_mm?: number;
  }) {
    const staged = loadStagedPatch(req.workspaceDir, req.staged_id);
    if (!staged) {
      return { ok: false, error: `未找到沙箱暂存单：${req.staged_id}` };
    }
    if (staged.status === 'applied') {
      return {
        ok: false,
        error: `沙箱暂存单 ${staged.staged_id} 已于此前落盘（checkpoint=${staged.applied_checkpoint_id ?? 'unknown'}），禁止重复落盘`,
      };
    }
    if (staged.status === 'applying' || staged.status === 'unconfirmed') {
      return {
        ok: false, status: staged.status, staged_id: staged.staged_id,
        error: `暂存单状态为 ${staged.status}，拒绝重复写入，请先查询 list_staged 并核对实板`,
      };
    }
    // Reserve before the first await. A client disconnect does not cancel the EDA command.
    updateStagedStatus(req.workspaceDir, staged.staged_id, 'applying');
    let finalStatus: StagedPcbPatchRecord['status'] = staged.status;
    let checkpointId: string | undefined;
    let writing = false;
    try {
      const scene = await resolveScene(undefined, req.session);
      const sch = checkSchematicConsistencyForPatch(scene, staged.patch, req.workspaceDir);
      if (!sch.ok) {
        return {
          ok: false,
          staged_id: staged.staged_id,
          error: `原理图一致性核验未通过，拒绝落盘：${sch.errors.join('；')}`,
          schematic_consistency: sch,
        };
      }
      writing = true;
      const res = await args.patchService.applyPatch({
        patch: staged.patch,
        workspaceDir: req.workspaceDir,
        session: req.session,
        options: {
          enforceBoardContainment: req.enforce_board_containment,
          minClearanceMm: req.min_clearance_mm ?? DEFAULT_CLEARANCE_MM,
        },
      });
      if (res.ok) {
        finalStatus = 'applied';
        checkpointId = res.checkpointId;
      }
      return {
        ...res,
        ...(res.checkpointId ? { checkpoint_id: res.checkpointId } : {}),
        ...(res.ok ? { semantic_diff: buildPatchSemanticDiff(scene, staged.patch) } : {}),
        staged_id: staged.staged_id,
      };
    } catch (err) {
      if (writing && /time[ -]?out|timed out|超时|回执异常|回滚未确认|disconnected|连接断开/i.test(String(err))) {
        finalStatus = 'unconfirmed';
        throw new Error(`暂存单 ${staged.staged_id} 写入结果未确认，请核对实板和撤销记录，禁止直接重试。原始错误 ${String(err)}`);
      }
      throw err;
    } finally {
      updateStagedStatus(req.workspaceDir, staged.staged_id, finalStatus, checkpointId);
    }
  }

  /**
   * Library 5 L3 unified runner:
   * - `mode: "cli_doc"`    -> progressive `lceda-pro doc` query (never dumps full namespace)
   * - `mode: "cli_script"` -> guarded live EasyEDA JS execution (board properties/setup/rules)
   * - `mode: "sandbox"`    -> isolated pure-VM sandbox JS (`pcb`, `geometry`, `blockBuilder`, `patchBuilder`)
   * - `mode: "tool"`       -> dispatches any Library 5 `tool_id` (builtin solver, sandbox script, or saved `cli_script`)
   */
  async function runTool(req: {
    mode?: 'tool' | 'sandbox' | 'cli_doc' | 'cli_script';
    tool_id?: string;
    script?: string;
    params?: Record<string, unknown>;
    doc_target?: 'api' | 'format';
    doc_search?: string;
    doc_class?: string;
    doc_method?: string;
    read_only?: boolean;
    block_id?: string;
    boundModuleId?: string;
    boundReworkRefs?: string[];
    apply?: boolean;
    include_patch?: boolean;
    timeout_ms?: number;
    expectedKind?: PcbToolKind;
    callerRole?: string;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }): Promise<Record<string, unknown>> {
    const params = req.params ?? {};
    const inferredMode: 'tool' | 'sandbox' | 'cli_doc' | 'cli_script' =
      req.mode ??
      (req.doc_target || req.doc_search || req.doc_class
        ? 'cli_doc'
        : req.tool_id?.trim()
          ? 'tool'
          : 'sandbox');

    // Mode A: Progressive EasyEDA CLI `doc` lookup
    if (inferredMode === 'cli_doc') {
      return args.patchService.runCliDoc({
        target: req.doc_target,
        search: req.doc_search,
        className: req.doc_class,
        methodName: req.doc_method,
      });
    }

    // Mode B: Guarded inline EasyEDA CLI JS execution
    if (inferredMode === 'cli_script') {
      if (!req.script?.trim()) {
        throw new Error('mode="cli_script" 必须提供 script 源码');
      }
      return args.patchService.runCliScript({
        script: req.script,
        params,
        session: req.session,
        callerRole: req.callerRole,
        readOnly: req.read_only === true,
        timeoutMs: req.timeout_ms,
      });
    }

    // Mode C: Inline ephemeral sandbox script
    if (inferredMode === 'sandbox' && req.script?.trim()) {
      const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: req.apply !== true });
      const sb = await executePcbSandboxScript({
        scriptSource: req.script,
        scene,
        lockedRefs: getLockedRefs(scene, req.workspaceDir),
        params,
        timeoutMs: req.timeout_ms,
      });
      if (!sb.ok) {
        return { ok: false, source: 'ephemeral_script', duration_ms: sb.durationMs, logs: sb.logs, error: sb.error };
      }
      if (req.expectedKind && sb.resultKind !== req.expectedKind) {
        return {
          ok: false,
          source: 'ephemeral_script',
          duration_ms: sb.durationMs,
          logs: sb.logs,
          error: `脚本输出类型不符：契约声明 kind="${req.expectedKind}"，实际返回 "${String(sb.resultKind)}"`,
        };
      }
      if (sb.resultKind === 'block' && sb.blockDraft) {
        const rawBlockId =
          req.block_id?.trim() ||
          (typeof params.block_id === 'string' && params.block_id.trim() ? params.block_id.trim() : '') ||
          (req.callerRole === 'pcb_layout' && req.boundModuleId?.trim() ? req.boundModuleId.trim() : '') ||
          'script_block';
        if (
          req.callerRole === 'pcb_layout' &&
          req.boundModuleId?.trim() &&
          rawBlockId !== req.boundModuleId.trim()
        ) {
          throw new Error(
            `模块隔离拦截：pcb_layout 仅允许写入绑定模块 ${req.boundModuleId.trim()}，禁止写入 ${rawBlockId}`,
          );
        }
        const blockId = assertValidBlockId(rawBlockId);
        const netMeta = projectNetMetaFromBrief(req.workspaceDir);
        let block = buildBlockFromSandboxDraft({
          scene,
          blockId,
          strategy: 'ephemeral_script',
          draft: sb.blockDraft,
          netMeta,
        });
        const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;
        const polished = await scoreAndAutoPolishModuleBlock(scene, block, {
          autoPolish: req.params?.auto_polish === true,
          netMeta,
          constraints,
        });
        block = polished.block;
        if (req.params?.preview_route !== false) {
          const activeIdx = Math.max(
            0,
            block.variants.findIndex((v) => v.variantId === block.activeVariantId),
          );
          const activeVar = block.variants[activeIdx];
          if (activeVar) {
            const previewRoute = await runBlockPreviewRoute(scene, block, activeVar, {
              constraints,
              netWidthsMm: parseNumericMap(req.params?.net_widths_mm),
              netClearancesMm: parseNumericMap(req.params?.net_clearances_mm),
              ...(typeof req.params?.via_hole_mm === 'number' && Number.isFinite(req.params.via_hole_mm)
                ? { viaHoleMm: req.params.via_hole_mm }
                : {}),
              ...(typeof req.params?.via_diameter_mm === 'number' && Number.isFinite(req.params.via_diameter_mm)
                ? { viaDiameterMm: req.params.via_diameter_mm }
                : {}),
              netViaHolesMm: parseNumericMap(req.params?.net_via_holes_mm),
              netViaDiametersMm: parseNumericMap(req.params?.net_via_diameters_mm),
              allowVias: req.params?.allow_vias !== false,
            });
            if (previewRoute) {
              const nextVariants = block.variants.slice();
              nextVariants[activeIdx] = attachPreviewRouteToVariant(activeVar, previewRoute);
              block = { ...block, variants: nextVariants };
            }
          }
        }
        const savedPath = saveBlock(req.workspaceDir, block);
        const rendered = await renderLocalBlockColorPng({
          block,
          scene,
          lockedRefs: args.patchService.resolveLockedRefs(scene, req.workspaceDir),
        });
        return {
          ok: true,
          source: 'ephemeral_script',
          result_kind: 'block',
          duration_ms: sb.durationMs,
          logs: sb.logs,
          ...(polished.autoPolishedRefs.length ? { auto_polished_refs: polished.autoPolishedRefs } : {}),
          block: summarizeBlock(block),
          saved_path: savedPath,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                },
              }
            : {}),
        };
      }
      if (sb.resultKind === 'patch' && sb.patchDraft) {
        const val = validatePcbPatchOffline(scene, sb.patchDraft, {
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
        });
        if (req.apply === true && val.ok) {
          const applied = await args.patchService.applyPatch({
            patch: sb.patchDraft,
            workspaceDir: req.workspaceDir,
            session: req.session,
          });
          return {
            ok: applied.ok,
            source: 'ephemeral_script',
            result_kind: 'patch',
            duration_ms: sb.durationMs,
            logs: sb.logs,
            applied: applied.ok,
            checkpoint_id: applied.checkpointId,
            validation: applied.validation,
            canvas_result: applied.canvasResult,
            ...(applied.ok ? { semantic_diff: buildPatchSemanticDiff(scene, sb.patchDraft) } : {}),
            patch: sb.patchDraft,
            ...(applied.error ? { error: applied.error } : {}),
          };
        }
        if (req.callerRole === 'pcb_layout') {
          return {
            ok: false,
            source: 'ephemeral_script',
            result_kind: 'patch',
            error: '权限拦截：pcb_layout 仅限局部成块 (block) 与只读诊断 (analyze)，禁止生成整板待落盘 PcbPatch 暂存单',
          };
        }
        const staged = saveStagedPatch(req.workspaceDir, {
          source: 'ephemeral_script',
          label: sb.patchDraft.label ?? 'sandbox-script-patch',
          scene_stamp: computeSceneStamp(scene, getLockedRefs(scene, req.workspaceDir)),
          validation_ok: val.ok,
          validation_errors: val.errors,
          patch_summary: val.summary,
          patch: sb.patchDraft,
        });
        return {
          ok: val.ok,
          source: 'ephemeral_script',
          result_kind: 'patch',
          staged_id: staged.staged_id,
          duration_ms: sb.durationMs,
          logs: sb.logs,
          applied: false,
          validation: { ok: val.ok, errors: val.errors, warnings: val.warnings, summary: val.summary },
          ...(req.include_patch === true ? { patch: sb.patchDraft } : {}),
        };
      }
      return {
        ok: true,
        source: 'ephemeral_script',
        result_kind: 'analyze',
        duration_ms: sb.durationMs,
        logs: sb.logs,
        analysis: sb.analysis,
      };
    }

    // Mode D: Registered Library 5 tool_id (builtin solver, saved sandbox script, or builtin/saved cli_script)
    const toolId = req.tool_id?.trim() ?? '';
    if (!toolId) {
      throw new Error('eda_pcb_tool_run 必须提供 tool_id、script 或 doc_search/doc_class');
    }
    const runtime = toolStore.getRuntimeL3(toolId);
    if (!runtime) {
      throw new Error(`PCB 脚本工具库中未找到工具：${toolId}`);
    }
    if (runtime.disabled) {
      throw new Error(`PCB 脚本工具库工具 ${toolId} 已被禁用`);
    }

    // Saved or builtin `cli_script`
    if (runtime.kind === 'cli_script') {
      try {
        const res =
          runtime.source === 'script' && runtime.script_source
            ? await args.patchService.runCliScript({
                script: runtime.script_source,
                params,
                session: req.session,
                callerRole: req.callerRole,
                readOnly: req.read_only === true,
                timeoutMs: req.timeout_ms,
              })
            : await executeBuiltinCliTool(runtime.builtin_key ?? toolId, params, req.workspaceDir, req.session);
        toolStore.recordUsage(toolId, Boolean((res as { ok?: boolean })?.ok !== false));
        return {
          ok: (res as { ok?: boolean })?.ok !== false,
          tool_id: toolId,
          source: runtime.source,
          result_kind: 'cli_script',
          ...res,
        };
      } catch (err) {
        toolStore.recordUsage(toolId, false);
        throw err;
      }
    }

    const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: req.apply !== true });

    if (runtime.source === 'script' && runtime.script_source) {
      if (runtime.status !== 'verified') {
        throw new Error(`PCB 脚本工具库脚本工具 ${toolId} 尚未通过沙盒自测验证（status=${runtime.status}），禁止直接执行`);
      }
      const res = await runTool({
        mode: 'sandbox',
        script: runtime.script_source,
        params,
        block_id: req.block_id,
        boundModuleId: req.boundModuleId,
        apply: req.apply,
        timeout_ms: req.timeout_ms,
        expectedKind: runtime.kind,
        callerRole: req.callerRole,
        workspaceDir: req.workspaceDir,
        session: req.session,
        sceneOverride: scene,
      });
      toolStore.recordUsage(toolId, Boolean(res.ok));
      return { ...res, tool_id: toolId, source: 'script' };
    }

    try {
      const requestedBlockId =
        req.block_id?.trim() ||
        (typeof params.block_id === 'string' && params.block_id.trim() ? params.block_id.trim() : '') ||
        (req.callerRole === 'pcb_layout' && req.boundModuleId?.trim() ? req.boundModuleId.trim() : '');
      if (
        runtime.kind === 'block' &&
        req.callerRole === 'pcb_layout' &&
        req.boundModuleId?.trim() &&
        requestedBlockId &&
        requestedBlockId !== req.boundModuleId.trim()
      ) {
        throw new Error(
          `模块隔离拦截：pcb_layout 仅允许写入绑定模块 ${req.boundModuleId.trim()}，禁止写入 ${requestedBlockId}`,
        );
      }
      const effectiveParams =
        (runtime.kind === 'block' || runtime.builtin_key === 'analyze.micro_judge') && requestedBlockId
          ? { ...params, block_id: requestedBlockId }
          : params;
      const out = await executeBuiltinTool(
        runtime.builtin_key ?? toolId,
        scene,
        effectiveParams,
        req.workspaceDir,
        req.session,
        { callerRole: req.callerRole, boundReworkRefs: req.boundReworkRefs },
      );
      toolStore.recordUsage(toolId, true);
      if (out.resultKind === 'block' && out.block) {
        const netMeta = projectNetMetaFromBrief(req.workspaceDir);
        const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;
        const polished = await scoreAndAutoPolishModuleBlock(scene, out.block, {
          autoPolish: params.auto_polish === true,
          netMeta,
          constraints,
        });
        let finalBlock = polished.block;
        if (params.preview_route !== false) {
          const activeIdx = Math.max(
            0,
            finalBlock.variants.findIndex((v) => v.variantId === finalBlock.activeVariantId),
          );
          const activeVar = finalBlock.variants[activeIdx];
          if (activeVar) {
            const previewRoute = await runBlockPreviewRoute(scene, finalBlock, activeVar, {
              constraints,
              netWidthsMm: parseNumericMap(params.net_widths_mm),
              netClearancesMm: parseNumericMap(params.net_clearances_mm),
              ...(typeof params.via_hole_mm === 'number' && Number.isFinite(params.via_hole_mm)
                ? { viaHoleMm: params.via_hole_mm }
                : {}),
              ...(typeof params.via_diameter_mm === 'number' && Number.isFinite(params.via_diameter_mm)
                ? { viaDiameterMm: params.via_diameter_mm }
                : {}),
              netViaHolesMm: parseNumericMap(params.net_via_holes_mm),
              netViaDiametersMm: parseNumericMap(params.net_via_diameters_mm),
              allowVias: params.allow_vias !== false,
            });
            if (previewRoute) {
              const nextVariants = finalBlock.variants.slice();
              nextVariants[activeIdx] = attachPreviewRouteToVariant(activeVar, previewRoute);
              finalBlock = { ...finalBlock, variants: nextVariants };
            }
          }
        }
        const savedPath = saveBlock(req.workspaceDir, finalBlock);
        const rendered = await renderLocalBlockColorPng({
          block: finalBlock,
          scene,
          lockedRefs: args.patchService.resolveLockedRefs(scene, req.workspaceDir),
        });
        return {
          ok: true,
          tool_id: toolId,
          source: 'builtin',
          result_kind: 'block',
          ...(polished.autoPolishedRefs.length ? { auto_polished_refs: polished.autoPolishedRefs } : {}),
          block: summarizeBlock(finalBlock),
          saved_path: savedPath,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                },
              }
            : {}),
        };
      }
      if (out.resultKind === 'patch' && out.patch) {
        const silkscreenOnly = req.callerRole === 'pcb_silkscreen';
        const val = validatePcbPatchOffline(scene, out.patch, {
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
          ...(silkscreenOnly ? { silkscreenOnly: true } : {}),
        });
        if (req.apply === true && val.ok) {
          const applied = await args.patchService.applyPatch({
            patch: out.patch,
            workspaceDir: req.workspaceDir,
            session: req.session,
            options: silkscreenOnly ? { silkscreenOnly: true } : undefined,
          });
          return {
            ok: applied.ok,
            tool_id: toolId,
            source: 'builtin',
            result_kind: 'patch',
            applied: applied.ok,
            checkpoint_id: applied.checkpointId,
            validation: applied.validation,
            canvas_result: applied.canvasResult,
            ...(applied.ok ? { semantic_diff: buildPatchSemanticDiff(scene, out.patch) } : {}),
            meta: out.meta,
            patch: out.patch,
            ...(out.previewPngBase64 ? { preview_png_base64: out.previewPngBase64 } : {}),
            ...(applied.error ? { error: applied.error } : {}),
          };
        }
        const staged = saveStagedPatch(req.workspaceDir, {
          source: toolId,
          label: out.patch.label ?? toolId,
          scene_stamp: computeSceneStamp(scene, getLockedRefs(scene, req.workspaceDir)),
          validation_ok: val.ok,
          validation_errors: val.errors,
          patch_summary: val.summary,
          patch: out.patch,
          ...(out.reworkScope ? { rework_scope: out.reworkScope } : {}),
        });
        return {
          ok: val.ok,
          tool_id: toolId,
          source: 'builtin',
          result_kind: 'patch',
          staged_id: staged.staged_id,
          applied: false,
          validation: { ok: val.ok, errors: val.errors, warnings: val.warnings, summary: val.summary },
          meta: out.meta,
          ...(out.previewPngBase64 ? { preview_png_base64: out.previewPngBase64 } : {}),
          ...(req.include_patch === true ? { patch: out.patch } : {}),
        };
      }
      return {
        ok: true,
        tool_id: toolId,
        source: 'builtin',
        result_kind: 'analyze',
        analysis: out.analysis,
        meta: out.meta,
        ...(out.previewPngBase64 ? { preview_png_base64: out.previewPngBase64 } : {}),
      };
    } catch (err) {
      toolStore.recordUsage(toolId, false);
      throw err;
    }
  }

  /**
   * Library 5 script verification & persistence:
   * - Sandbox scripts (`block`/`patch`/`analyze`): static audit + real Worker sandbox smoke test.
   * - CLI scripts (`cli_script`): static CLI security audit + anti-bypass check + async JS parse check
   *   (does NOT destructively mutate the live board during save).
   */
  async function saveScriptTool(req: {
    input: UpsertScriptToolInput;
    smokeTestParams?: Record<string, unknown>;
    callerRole?: string;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }) {
    if (req.input.kind === 'cli_script') {
      const cliAudit = auditCliScriptSource(req.input.script_source, {
        callerRole: req.callerRole,
      });
      if (!cliAudit.ok) {
        return { ok: false, error: cliAudit.error };
      }
      const saved = toolStore.upsertScriptTool(
        {
          ...req.input,
          category: req.input.category ?? 'cli',
          status: 'verified',
        },
        { allowOverwriteCliScript: req.callerRole !== 'pcb_layout' },
      );
      return {
        ok: true,
        smoke_checked: true,
        smoke_result: { mode: 'cli_script_static_syntax_audit' },
        tool: saved,
      };
    }

    const audit = staticAuditSandboxScript(req.input.script_source);
    if (!audit.ok) {
      return { ok: false, error: audit.error };
    }

    // Capture scene separately so ONLY offline-EDA absence degrades to `ephemeral`,
    // never swallowing sandbox/validator crashes!
    let scene: Scene | null = req.sceneOverride ?? null;
    if (!scene) {
      try {
        scene = (await args.patchService.captureLiveScene(req.session)).scene;
      } catch {
        scene = null;
      }
    }

    let smokeChecked = false;
    let smokeResult: Record<string, unknown> | undefined;
    if (scene) {
      const sb = await executePcbSandboxScript({
        scriptSource: req.input.script_source,
        scene,
        lockedRefs: getLockedRefs(scene, req.workspaceDir),
        params: req.smokeTestParams ?? req.input.test_input ?? {},
      });
      if (!sb.ok) {
        return {
          ok: false,
          error: `脚本入库沙盒自测失败，拒绝晋级 verified：${sb.error}`,
          logs: sb.logs,
        };
      }
      if (sb.resultKind !== req.input.kind) {
        return {
          ok: false,
          error: `脚本自测输出类型与声明不符：声明 kind="${req.input.kind}"，实际返回 "${String(sb.resultKind)}"`,
        };
      }
      if (req.input.kind === 'block' && !sb.blockDraft) {
        return {
          ok: false,
          error: 'kind="block" 脚本自测未返回有效 block 结构（需用 blockBuilder.build() 或返回 { kind: "block", parts: [...] }）',
        };
      }
      if (req.input.kind === 'patch') {
        if (!sb.patchDraft) {
          return {
            ok: false,
            error: 'kind="patch" 脚本自测未返回有效 PcbPatch 结构（需用 patchBuilder.build()）',
          };
        }
        const val = validatePcbPatchOffline(scene, sb.patchDraft, {
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
        });
        if (!val.ok) {
          return {
            ok: false,
            error: `脚本产出的 PcbPatch 未通过物理/锁安全校验：${val.errors.join('; ')}`,
          };
        }
      }
      smokeChecked = true;
      smokeResult = { duration_ms: sb.durationMs, result_kind: sb.resultKind, logs: sb.logs };
    }

    const saved = toolStore.upsertScriptTool(
      {
        ...req.input,
        status: smokeChecked ? 'verified' : 'ephemeral',
      },
      { allowOverwriteCliScript: req.callerRole !== 'pcb_layout' },
    );

    return {
      ok: true,
      smoke_checked: smokeChecked,
      smoke_result: smokeResult,
      tool: saved,
    };
  }

  return {
    toolStore,
    patchService: args.patchService,
    searchTools: (q: SearchPcbToolsInput) => toolStore.searchL1(q),
    getToolSpec: (toolId: string, includeSource = false) =>
      toolStore.getSpecL2(toolId, { includeSource }),
    getToolStats: () => toolStore.getStats(),
    listBlocks: (workspaceDir?: string) => loadAllBlocks(workspaceDir).map(summarizeBlock),
    getBlock: (workspaceDir: string | undefined, blockId: string) =>
      loadAllBlocks(workspaceDir).find((b) => b.blockId === blockId) ?? null,
    deleteBlocks,
    listStagedPatches,
    loadStagedPatch,
    reviewStagedPatch,
    applyStagedPatch,
    buildBlock,
    packBlocks,
    runTool,
    saveScriptTool,
  };
}

export type BlockFirstService = ReturnType<typeof createBlockFirstService>;
