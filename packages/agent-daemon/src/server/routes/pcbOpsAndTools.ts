// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { InvalidJsonBodyError } from '../httpHelpers.js';
import { resolveTrustedPcbCwd, isStrictAnonymousHealthCaller, redactHealthPaths } from '../pcbRouteHelpers.js';
import { capturePcbSceneReadOnly } from '../../pcb/layoutService.js';
import { readPcbBrief } from '../../pcb/briefStore.js';
import { loadCompressedModuleDigests, previewInterModuleTrunks, readPcbFloorplan } from '../../pcb/floorplanService.js';
import { runPcbFullAudit, type OfficialDrcInput } from '../../pcb/reviewAuditService.js';
import {
  bumpCopperRevision,
  bumpSilkRevision,
  checkApplyStagedGate,
  checkExportGate,
  checkSilkscreenDispatchGate,
  getPcbReviewContractSummary,
  recordDetailedDrcEvidence,
  recordDfmEvidence,
  recordExportEvidence,
  recordLandedApplyEvidence,
  recordRatlinesEvidence,
  recordSimulateEvidence,
  recordStagedReviewEvidence,
  validateAndSubmitPcbReview,
  type SubmitPcbReviewInput,
} from '../../pcb/pcbReviewContract.js';
import type { PcbDfmCheckOptions } from '../../pcb/pcbDfmService.js';
import type { PcbSimulateOptions } from '../../pcb/pcbSimulateService.js';
import type { NativePcbOpInput } from '../../pcb/pcbApplyNativeOps.js';
import type { PcbPatch } from '../../pcb/pcbPatch.js';
import { getRustCoreStatus } from '../../pcb/rustCoreBridge.js';
import { NEURAL_MODEL_IDS, getNeuralModelStatus, reloadNeuralModelRegistryFromConfig, testNeuralRuntime, type NeuralModelId } from '../../ml/modelRegistry.js';
import { CanvasLockBusyError } from '../../tools/edaInspectService.js';

export async function handlePcbOpsAndToolsRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { options, withCanvasLock, bridge, resolveWorkspaceForProject, pcbPatchService, blockFirst, pcbDfmService, pcbSimulateService, resolveToolsRunAllowedRoles } = serverCtx;
  const { req, res, urlPath, readJsonBody, sendJson, enforceAgentRbac } = reqCtx;

    if (urlPath === '/api/eda/pcb/patch' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const action = typeof body.action === 'string' && body.action.trim() ? body.action.trim() : 'dry_run';
        const silkAllowedPatchActions = action === 'screenshot' || action === 'list_undo' || action === 'undo';
        const rbac = enforceAgentRbac({
          allowedRoles: silkAllowedPatchActions ? ['pcb_review', 'pcb_silkscreen', 'general'] : ['pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return true;
        }
        const callerRole = rbac.resolved.identity?.role;
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        const session = typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;

        if (action === 'reconcile_landing') {
          const landing_check=await pcbPatchService.checkLanding(cwd,session,
            typeof body.accept_observed_stamp==='string'?body.accept_observed_stamp:undefined);
          if (landing_check.status !== 'clear' && landing_check.staged_id) {
            blockFirst.reconcileStagedLandingStatus(cwd, landing_check.staged_id, landing_check.status, landing_check.checkpoint_id);
          }
          if (landing_check.status==='matched' && landing_check.staged_id)
            recordLandedApplyEvidence(cwd,landing_check.staged_id,landing_check.checkpoint_id);
          else if (landing_check.status==='acknowledged') bumpCopperRevision(cwd,'reconcile_landing');
          sendJson(200,{ok:true,landing_check});
          return true;
        }
        if (action === 'list_staged') {
          sendJson(200, { ok: true, staged: blockFirst.listStagedPatches(cwd) });
          return true;
        }
        if (action === 'review_staged') {
          const zoomRegionMm =
            body.zoom_region_mm && typeof body.zoom_region_mm === 'object' && !Array.isArray(body.zoom_region_mm)
              ? (() => {
                  const z = body.zoom_region_mm as Record<string, unknown>;
                  const minXMm = Number(z.minXMm ?? z.min_x_mm);
                  const minYMm = Number(z.minYMm ?? z.min_y_mm);
                  const maxXMm = Number(z.maxXMm ?? z.max_x_mm);
                  const maxYMm = Number(z.maxYMm ?? z.max_y_mm);
                  return Number.isFinite(minXMm) && Number.isFinite(minYMm) && Number.isFinite(maxXMm) && Number.isFinite(maxYMm)
                    ? { minXMm, minYMm, maxXMm, maxYMm }
                    : undefined;
                })()
              : undefined;
          const rev = await blockFirst.reviewStagedPatch({
            staged_id: typeof body.staged_id === 'string' ? body.staged_id : undefined,
            ...(zoomRegionMm ? { zoom_region_mm: zoomRegionMm } : {}),
            workspaceDir: cwd,
            session,
          });
          if (rev.ok !== false && cwd) {
            recordStagedReviewEvidence(cwd, rev as unknown as Record<string, unknown>);
          }
          sendJson(rev.ok === false && rev.error ? 400 : 200, rev);
          return true;
        }
        if (action === 'list_undo') {
          sendJson(200, { ok: true, checkpoints: pcbPatchService.listUndoCheckpoints(cwd) });
          return true;
        }
        if (action === 'breaker_status') {
          sendJson(200, { ok: true, entries: pcbPatchService.getCircuitBreakerStatus(cwd) });
          return true;
        }
        if (action === 'record_attempt') {
          const entry = pcbPatchService.recordProblemAttempt({
            workspaceDir: cwd,
            stage: typeof body.stage === 'string' ? body.stage : 'stage3',
            category: typeof body.category === 'string' ? body.category : 'drc',
            refs: Array.isArray(body.refs) ? (body.refs as string[]) : [],
            nets: Array.isArray(body.nets) ? (body.nets as string[]) : [],
            metric: Number(body.metric ?? 1),
            summary: typeof body.summary === 'string' ? body.summary : undefined,
            maxStrikes: typeof body.max_strikes === 'number' && Number.isFinite(body.max_strikes) ? body.max_strikes : 3,
          });
          sendJson(200, { ok: true, tripped: entry.tripped, entry });
          return true;
        }
        if (action === 'undo') {
          const res = await pcbPatchService.undoCheckpoint({
            workspaceDir: cwd,
            checkpointId: typeof body.checkpoint_id === 'string' ? body.checkpoint_id : undefined,
            session,
            ...(callerRole === 'pcb_silkscreen' ? { silkscreenOnly: true } : {}),
          });
          if (res.ok && cwd) {
            if (callerRole === 'pcb_silkscreen') {
              bumpSilkRevision(cwd, 'pcb_patch_undo_silk');
            } else {
              bumpCopperRevision(cwd, 'pcb_patch_undo');
            }
          }
          sendJson(res.ok ? 200 : 400, res);
          return true;
        }
        if (
          action === 'import_changes' ||
          action === 'detailed_drc' ||
          action === 'ratlines' ||
          action === 'screenshot' ||
          action === 'export'
        ) {
          if (action === 'export' && cwd) {
            // Preserve strict path-traversal 400 rejection before Gate 5 signoff check
            const rawOutDir = typeof body.output_dir === 'string' ? body.output_dir.trim() : '';
            const rawFileName = typeof body.file_name === 'string' ? body.file_name.trim() : '';
            const safeRoot = `${cwd.replace(/[\\/]+$/, '')}${process.platform === 'win32' ? '\\' : '/'}.eda-agent`;
            const suspiciousPath =
              (rawOutDir && !rawOutDir.toLowerCase().includes('.eda-agent')) ||
              (rawFileName && (/[\\/]/.test(rawFileName) || rawFileName.includes('..')));
            if (!suspiciousPath) {
              const expGate = checkExportGate(cwd);
              if (!expGate.ok) {
                sendJson(409, { ok: false, code: expGate.code, error: expGate.error, details: expGate.details });
                return true;
              }
            }
            void safeRoot;
          }
          const op: NativePcbOpInput = {
            action,
            ...(typeof body.schematic_uuid === 'string' ? { schematicUuid: body.schematic_uuid } : {}),
            ...(typeof body.force === 'boolean' ? { force: body.force } : {}),
            ...(typeof body.include_groups === 'boolean' ? { includeGroups: body.include_groups } : {}),
            ...(typeof body.filter_net === 'string' && body.filter_net.trim() ? { filterNet: body.filter_net.trim() } : {}),
            ...(typeof body.filter_type === 'string' && body.filter_type.trim() ? { filterType: body.filter_type.trim() } : {}),
            ...(typeof body.limit === 'number' && Number.isFinite(body.limit) ? { maxViolations: body.limit } : {}),
            ...(typeof body.max_ratlines === 'number' ? { maxRatlines: body.max_ratlines } : {}),
            ...(typeof body.mode_3d === 'boolean' ? { mode3d: body.mode_3d } : {}),
            ...(body.zoom_region_mm && typeof body.zoom_region_mm === 'object' && !Array.isArray(body.zoom_region_mm)
              ? { zoomRegionMm: body.zoom_region_mm as NativePcbOpInput['zoomRegionMm'] }
              : {}),
            ...(typeof body.export_kind === 'string'
              ? { exportKind: body.export_kind as NativePcbOpInput['exportKind'] }
              : {}),
            ...(typeof body.export_format === 'string' ? { exportFormat: body.export_format } : {}),
            ...(typeof body.output_dir === 'string' ? { outputDir: body.output_dir } : {}),
            ...(typeof body.file_name === 'string' ? { fileName: body.file_name } : {}),
          };
          const res = await pcbPatchService.runNativeOp({ op, workspaceDir: cwd, session });
          if (res.ok !== false && cwd) {
            const rec = res as unknown as Record<string, unknown>;
            if (action === 'ratlines') recordRatlinesEvidence(cwd, rec);
            else if (action === 'detailed_drc') recordDetailedDrcEvidence(cwd, rec);
            else if (action === 'import_changes') bumpCopperRevision(cwd, 'import_changes');
            else if (action === 'export') {
              recordExportEvidence(
                cwd,
                typeof body.export_kind === 'string' ? body.export_kind : 'gerber',
                typeof rec.outputPath === 'string'
                  ? rec.outputPath
                  : typeof rec.filePath === 'string'
                    ? rec.filePath
                    : typeof rec.fileName === 'string'
                      ? rec.fileName
                      : undefined,
              );
            }
          }
          sendJson(res.ok === false ? 400 : 200, res);
          return true;
        }

        if (action === 'apply' && typeof body.staged_id === 'string' && body.staged_id.trim()) {
          const stagedId = body.staged_id.trim();
          const applyGate = checkApplyStagedGate(cwd, stagedId);
          if (!applyGate.ok) {
            sendJson(409, { ok: false, code: applyGate.code, error: applyGate.error, details: applyGate.details });
            return true;
          }
          const safeClearanceMm =
            typeof body.min_clearance_mm === 'number' && Number.isFinite(body.min_clearance_mm)
              ? Math.max(0.15, body.min_clearance_mm)
              : 0.15;
          const res = await blockFirst.applyStagedPatch({
            staged_id: stagedId,
            workspaceDir: cwd,
            session,
            min_clearance_mm: safeClearanceMm,
            enforce_board_containment: true,
          });
          if (res.ok && cwd) {
            const cpId = typeof (res as { checkpointId?: unknown }).checkpointId === 'string'
              ? (res as { checkpointId: string }).checkpointId
              : undefined;
            if ('landing_check' in res && res.landing_check?.status==='hold') bumpCopperRevision(cwd,'landing_hold:'+stagedId);
            else recordLandedApplyEvidence(cwd, stagedId, cpId);
          }
          sendJson(res.ok ? 200 : 400, res);
          return true;
        }

        const patch = body.patch as PcbPatch | undefined;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          sendJson(400, { ok: false, error: '缺少 patch 或 staged_id 参数' });
          return true;
        }
        if (action === 'apply') {
          // Never allow live `apply` callers to disable board containment or lower clearance below safety floor!
          const safeClearanceMm =
            typeof body.min_clearance_mm === 'number' && Number.isFinite(body.min_clearance_mm)
              ? Math.max(0.15, body.min_clearance_mm)
              : 0.15;
          const res = await pcbPatchService.applyPatch({
            patch,
            workspaceDir: cwd,
            session,
            options: {
              minClearanceMm: safeClearanceMm,
              enforceBoardContainment: true,
            },
          });
          if (res.ok && cwd) {
            if (callerRole === 'pcb_silkscreen') {
              bumpSilkRevision(cwd, 'patch_apply_silk');
            } else {
              bumpCopperRevision(cwd, 'patch_apply');
            }
          }
          sendJson(res.ok ? 200 : 400, res);
          return true;
        }

        const res = await pcbPatchService.dryRunPatch({
          patch,
          workspaceDir: cwd,
          session,
          options: {
            ...(typeof body.min_clearance_mm === 'number' && Number.isFinite(body.min_clearance_mm)
              ? { minClearanceMm: Math.max(0, body.min_clearance_mm) }
              : {}),
            ...(typeof body.enforce_board_containment === 'boolean'
              ? { enforceBoardContainment: body.enforce_board_containment }
              : {}),
          },
        });
        sendJson(200, res);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return true;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/dfm' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rawScope =
          body.scope === 'electrical' || body.scope === 'silkscreen' || body.scope === 'all'
            ? body.scope
            : undefined;
        const isSilkOnlyDfm =
          rawScope === 'silkscreen' &&
          (body.open_in_external_dfm === undefined || body.open_in_external_dfm === 'none');
        const rbac = enforceAgentRbac({
          allowedRoles: isSilkOnlyDfm ? ['pcb_review', 'pcb_silkscreen', 'general'] : ['pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return true;
        }
        const effectiveScope =
          rbac.resolved.identity?.role === 'pcb_silkscreen' ? 'silkscreen' : rawScope;
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        const session = typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        const rawMaterial =
          typeof body.board_material === 'string' && body.board_material.trim()
            ? body.board_material.trim()
            : typeof body.material === 'string' && body.material.trim()
              ? body.material.trim()
              : undefined;
        const rawOuterOz =
          typeof body.copper_weight_oz === 'number' && Number.isFinite(body.copper_weight_oz)
            ? body.copper_weight_oz
            : typeof body.outer_copper_oz === 'number' && Number.isFinite(body.outer_copper_oz)
              ? body.outer_copper_oz
              : undefined;
        const rawInnerOz =
          typeof body.inner_copper_weight_oz === 'number' && Number.isFinite(body.inner_copper_weight_oz)
            ? body.inner_copper_weight_oz
            : typeof body.inner_copper_oz === 'number' && Number.isFinite(body.inner_copper_oz)
              ? body.inner_copper_oz
              : undefined;
        const rawSmt =
          body.smt_tier === 'economic' || body.smt_tier === 'economy' || body.smt_standard === 'economy'
            ? 'economy'
            : body.smt_tier === 'standard' || body.smt_standard === 'standard'
              ? 'standard'
              : undefined;
        const dfmOpts: PcbDfmCheckOptions = {
          workspaceDir: cwd,
          session,
          ...(effectiveScope ? { scope: effectiveScope } : {}),
          ...(rawMaterial ? { material: rawMaterial } : {}),
          ...(typeof body.board_thickness_mm === 'number' && Number.isFinite(body.board_thickness_mm)
            ? { board_thickness_mm: body.board_thickness_mm }
            : {}),
          ...(rawOuterOz !== undefined ? { outer_copper_oz: rawOuterOz } : {}),
          ...(rawInnerOz !== undefined ? { inner_copper_oz: rawInnerOz } : {}),
          ...(rawSmt ? { smt_standard: rawSmt } : {}),
          ...(typeof body.include_smt === 'boolean' ? { include_smt: body.include_smt } : {}),
          ...(typeof body.allow_via_in_pad === 'boolean' ? { allow_via_in_pad: body.allow_via_in_pad } : {}),
          ...(typeof body.check_same_net_pad_spacing_mm === 'number' && Number.isFinite(body.check_same_net_pad_spacing_mm)
            ? { check_same_net_pad_spacing_mm: body.check_same_net_pad_spacing_mm }
            : {}),
          ...(body.open_in_external_dfm === 'none' ||
          body.open_in_external_dfm === 'jlc' ||
          body.open_in_external_dfm === 'cam350'
            ? { open_in_external_dfm: body.open_in_external_dfm }
            : {}),
          ...(typeof body.external_dfm_path === 'string' && body.external_dfm_path.trim()
            ? { external_dfm_path: body.external_dfm_path.trim() }
            : {}),
        };
        const report = await pcbDfmService.runDfmCheck(dfmOpts);
        if (report?.ok !== false && cwd) {
          recordDfmEvidence(cwd, report as unknown as Record<string, unknown>, effectiveScope ?? 'all');
        }
        sendJson(200, report);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return true;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/simulate' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rbac = enforceAgentRbac({
          allowedRoles: ['pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return true;
        }
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        const session = typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        const simOpts: PcbSimulateOptions = {
          workspaceDir: cwd,
          session,
          ...(Array.isArray(body.analyses) ? { analyses: body.analyses as PcbSimulateOptions['analyses'] } : {}),
          ...(typeof body.stackup_preset === 'string' && body.stackup_preset.trim()
            ? { stackup_preset: body.stackup_preset.trim() as PcbSimulateOptions['stackup_preset'] }
            : {}),
          ...(typeof body.copper_weight_oz === 'number' && Number.isFinite(body.copper_weight_oz)
            ? { copper_weight_oz: body.copper_weight_oz }
            : {}),
          ...(typeof body.ambient_temp_c === 'number' && Number.isFinite(body.ambient_temp_c)
            ? { ambient_temp_c: body.ambient_temp_c }
            : {}),
          ...(Array.isArray(body.power_loads)
            ? { power_loads: body.power_loads as PcbSimulateOptions['power_loads'] }
            : {}),
          ...(Array.isArray(body.diff_pairs)
            ? { diff_pairs: body.diff_pairs as PcbSimulateOptions['diff_pairs'] }
            : {}),
          ...(Array.isArray(body.critical_nets)
            ? { critical_nets: body.critical_nets as PcbSimulateOptions['critical_nets'] }
            : {}),
          ...(Array.isArray(body.power_dissipation)
            ? { power_dissipation: body.power_dissipation as PcbSimulateOptions['power_dissipation'] }
            : {}),
        };
        const report = await pcbSimulateService.runSimulation(simOpts);
        if (report?.ok !== false && cwd) {
          recordSimulateEvidence(cwd, report as unknown as Record<string, unknown>);
        }
        sendJson(200, report);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return true;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/review/submit' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rbac = enforceAgentRbac({
          allowedRoles: ['pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return true;
        }
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return true;
        }
        const stageRaw = typeof body.review_stage === 'string' ? body.review_stage.trim() : '';
        const verdictRaw = typeof body.verdict === 'string' ? body.verdict.trim() : '';
        if (stageRaw !== 'land_placement' && stageRaw !== 'electrical_signoff' && stageRaw !== 'final_export') {
          sendJson(400, { ok: false, error: 'review_stage 须为 land_placement / electrical_signoff / final_export' });
          return true;
        }
        if (
          verdictRaw !== 'landed' &&
          verdictRaw !== 'rejected' &&
          verdictRaw !== 'pass' &&
          verdictRaw !== 'needs_fix' &&
          verdictRaw !== 'exported' &&
          verdictRaw !== 'reverted'
        ) {
          sendJson(400, { ok: false, error: 'verdict 须为 landed / rejected / pass / needs_fix / exported / reverted' });
          return true;
        }
        const submitInput: SubmitPcbReviewInput = {
          review_stage: stageRaw,
          verdict: verdictRaw,
          ...(typeof body.staged_id === 'string' && body.staged_id.trim() ? { staged_id: body.staged_id.trim() } : {}),
          ...(typeof body.recommended_scope === 'string' ? { recommended_scope: body.recommended_scope as SubmitPcbReviewInput['recommended_scope'] } : {}),
          summary: typeof body.summary === 'string' ? body.summary : '',
          ...(Array.isArray(body.defects) ? { defects: body.defects as SubmitPcbReviewInput['defects'] } : {}),
          ...(Array.isArray(body.waivers) ? { waivers: body.waivers as SubmitPcbReviewInput['waivers'] } : {}),
        };
        const res = validateAndSubmitPcbReview(cwd, submitInput);
        sendJson(res.ok ? 200 : res.code === 'missing_summary' || res.code === 'invalid_waiver' ? 400 : 409, res);
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/review/contract' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rbac = enforceAgentRbac({
          allowedRoles: ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'audit', 'general'],
          body,
        });
        if (!rbac.ok) {
          return true;
        }
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        const summary = getPcbReviewContractSummary(cwd);
        const checkGate = typeof body.check_gate === 'string' ? body.check_gate.trim() : '';
        if (checkGate === 'silkscreen_dispatch') {
          const g = checkSilkscreenDispatchGate(cwd);
          sendJson(g.ok ? 200 : 409, { ok: g.ok, ...(g.code ? { code: g.code } : {}), ...(g.error ? { error: g.error } : {}), contract: summary });
          return true;
        }
        if (checkGate === 'export') {
          const g = checkExportGate(cwd);
          sendJson(g.ok ? 200 : 409, { ok: g.ok, ...(g.code ? { code: g.code } : {}), ...(g.error ? { error: g.error } : {}), contract: summary });
          return true;
        }
        sendJson(200, { ok: true, contract: summary });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/tools/search' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'audit', 'general'],
            body,
          }).ok
        ) {
          return true;
        }
        const items = blockFirst.searchTools({
          query: typeof body.query === 'string' ? body.query : undefined,
          kind:
            body.kind === 'block' ||
            body.kind === 'patch' ||
            body.kind === 'analyze' ||
            body.kind === 'cli_script'
              ? body.kind
              : undefined,
          category: typeof body.category === 'string' ? (body.category as never) : undefined,
          tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
          source: body.source === 'builtin' || body.source === 'script' ? body.source : undefined,
          include_disabled: body.include_disabled === true,
          limit: typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : 12,
        });
        sendJson(200, { ok: true, count: items.length, stats: blockFirst.getToolStats(), tools: items });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/tools/spec' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const wantsSource = body.include_source === true;
        if (
          !enforceAgentRbac({
            allowedRoles: wantsSource
              ? ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'general']
              : ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'pcb_silkscreen', 'audit', 'general'],
            body,
          }).ok
        ) {
          return true;
        }
        const toolId = typeof body.tool_id === 'string' ? body.tool_id.trim() : '';
        if (!toolId) {
          sendJson(400, { ok: false, error: '缺少 tool_id 参数' });
          return true;
        }
        const spec = blockFirst.getToolSpec(toolId, wantsSource);
        if (!spec) {
          sendJson(404, { ok: false, error: `PCB 脚本工具库未找到工具：${toolId}` });
          return true;
        }
        sendJson(200, { ok: true, spec });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/tools/run' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const modeRaw =
          body.mode === 'tool' ||
          body.mode === 'sandbox' ||
          body.mode === 'cli_doc' ||
          body.mode === 'cli_script'
            ? body.mode
            : undefined;
        const callerToolId = typeof body.tool_id === 'string' ? body.tool_id.trim() : '';
        const wantsApply = body.apply === true;
        const rbac = enforceAgentRbac({
          allowedRoles: resolveToolsRunAllowedRoles(body),
          body,
          checkModuleScope: true,
        });
        if (!rbac.ok) {
          return true;
        }
        const callerRole = rbac.resolved.identity?.role;
        const boundModuleId = rbac.resolved.identity?.moduleId?.trim() || undefined;
        const boundReworkRefs = rbac.resolved.identity?.reworkRefs?.length
          ? rbac.resolved.identity.reworkRefs
          : undefined;
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        const result = await blockFirst.runTool({
          mode: modeRaw,
          tool_id: callerToolId || undefined,
          script: typeof body.script === 'string' ? body.script : undefined,
          params:
            body.params && typeof body.params === 'object' && !Array.isArray(body.params)
              ? (body.params as Record<string, unknown>)
              : undefined,
          doc_target: body.doc_target === 'format' ? 'format' : body.doc_target === 'api' ? 'api' : undefined,
          doc_search: typeof body.doc_search === 'string' ? body.doc_search : undefined,
          doc_class: typeof body.doc_class === 'string' ? body.doc_class : undefined,
          doc_method: typeof body.doc_method === 'string' ? body.doc_method : undefined,
          read_only: body.read_only === true,
          block_id: typeof body.block_id === 'string' ? body.block_id : undefined,
          neighbor_block_ids: Array.isArray(body.neighbor_block_ids)
            ? (body.neighbor_block_ids as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : undefined,
          boundModuleId,
          boundReworkRefs,
          apply: wantsApply,
          include_patch: body.include_patch === true,
          timeout_ms: typeof body.timeout_ms === 'number' && Number.isFinite(body.timeout_ms) ? body.timeout_ms : undefined,
          callerRole,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        if (result.ok !== false && cwd) {
          const resRec = result as unknown as Record<string, unknown>;
          const nestedRes =
            resRec.result && typeof resRec.result === 'object'
              ? (resRec.result as Record<string, unknown>)
              : undefined;
          const didApplyPatch =
            wantsApply &&
            (resRec.applied === true || resRec.checkpoint_id !== undefined || resRec.checkpointId !== undefined);
          const didWriteCli =
            (modeRaw === 'cli_script' || resRec.result_kind === 'cli_script') && body.read_only !== true;
          const isReadOnlyTool = callerToolId.startsWith('cli.') && /read|info|open_or_switch/i.test(callerToolId);
          const cliMutated = resRec.didMutate !== false && nestedRes?.didMutate !== false;
          if (didApplyPatch || (didWriteCli && !isReadOnlyTool && cliMutated)) {
            if (callerRole === 'pcb_silkscreen' || callerToolId.startsWith('silk.')) {
              bumpSilkRevision(cwd, callerToolId || 'silk_tool');
            } else {
              bumpCopperRevision(cwd, callerToolId || modeRaw || 'tools_run');
            }
          }
        }
        sendJson(result.ok === false ? 400 : 200, result);
      } catch (e) {
        if (e instanceof CanvasLockBusyError) {
          sendJson(503, {
            ok: false,
            code: 'CANVAS_BUSY',
            commit_state: 'NOT_COMMITTED',
            holder_operation: e.holderOperation,
            held_for_ms: e.heldForMs,
            waited_ms: e.waitedMs,
            queue_depth: e.queueDepth,
            error: e.message,
          });
          return true;
        }
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/tools/save' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const kind =
          body.kind === 'block' ||
          body.kind === 'patch' ||
          body.kind === 'analyze' ||
          body.kind === 'cli_script'
            ? body.kind
            : null;
        const rbac = enforceAgentRbac({
          allowedRoles:
            kind === 'cli_script' || kind === 'patch'
              ? ['pcb_floorplan', 'general']
              : ['pcb_floorplan', 'pcb_layout', 'general'],
          body,
        });
        if (!rbac.ok) {
          return true;
        }
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        if (!kind) {
          sendJson(400, { ok: false, error: 'kind 须为 block / patch / analyze / cli_script' });
          return true;
        }
        const res = await blockFirst.saveScriptTool({
          input: {
            tool_id: String(body.tool_id ?? ''),
            kind,
            category: typeof body.category === 'string' ? (body.category as never) : kind === 'cli_script' ? 'cli' : 'custom',
            title: String(body.title ?? ''),
            summary: String(body.summary ?? ''),
            tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
            params_schema:
              body.params_schema && typeof body.params_schema === 'object'
                ? (body.params_schema as Record<string, unknown>)
                : undefined,
            returns_spec: typeof body.returns_spec === 'string' ? body.returns_spec : undefined,
            preconditions: Array.isArray(body.preconditions) ? (body.preconditions as string[]) : undefined,
            examples: Array.isArray(body.examples)
              ? (body.examples as Array<{ title: string; params: Record<string, unknown> }>)
              : undefined,
            notes: typeof body.notes === 'string' ? body.notes : undefined,
            script_source: String(body.script_source ?? body.script ?? ''),
            test_input:
              body.smoke_test_params && typeof body.smoke_test_params === 'object'
                ? (body.smoke_test_params as Record<string, unknown>)
                : undefined,
          },
          smokeTestParams:
            body.smoke_test_params && typeof body.smoke_test_params === 'object'
              ? (body.smoke_test_params as Record<string, unknown>)
              : undefined,
          callerRole: rbac.resolved.identity?.role,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        sendJson(res.ok ? 200 : 400, res);
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/module-digests/load' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return true;
        }
        const brief = readPcbBrief(cwd);
        const floorplan = readPcbFloorplan(cwd);
        const loaded = loadCompressedModuleDigests(cwd, brief, floorplan);
        sendJson(200, { ok: true, ...loaded });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/trunk-route/preview' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return true;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return true;
        }
        const brief = readPcbBrief(cwd);
        const floorplan = readPcbFloorplan(cwd);
        const result = previewInterModuleTrunks({
          workspaceDir: cwd,
          brief,
          floorplan,
          saveSummary: body.save_summary !== false,
        });
        sendJson(200, { ok: true, ...result });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/full-audit' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd' });
          return true;
        }
        let scene = null;
        if (body.include_pcb !== false) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(
              options.pcbCliOverride ?? bridge,
              withCanvasLock,
              requestedSession,
              cwd ?? options.workspaceDir,
            );
            scene = snap.scene;
          } catch {
            /* offline contract audit still works without live PCB */
          }
        }
        let officialDrc: OfficialDrcInput | null = null;
        if (body.include_official_drc !== false && bridge.getContext().connected) {
          try {
            const rawDrc = await bridge.callEda('pcb_Drc.check', [false, false, true], 25000);
            if (typeof rawDrc === 'boolean') {
              officialDrc = {
                passed: rawDrc,
                errorCount: rawDrc ? 0 : 1,
                summary: rawDrc ? '嘉立创官方 PCB DRC 通过' : '嘉立创官方 PCB DRC 检出违规，请在客户端 DRC 面板查看明细',
              };
            } else if (Array.isArray(rawDrc)) {
              const errors = rawDrc.filter(
                (item) =>
                  item &&
                  typeof item === 'object' &&
                  String((item as Record<string, unknown>).type ?? 'error').toLowerCase() !== 'warning',
              );
              const warnings = rawDrc.length - errors.length;
              officialDrc = {
                passed: errors.length === 0,
                errorCount: errors.length,
                warningCount: warnings,
                summary: `官方 PCB DRC：${errors.length} 错误 / ${warnings} 警告`,
              };
            }
          } catch {
            /* best-effort official PCB DRC */
          }
        }
        const report = runPcbFullAudit({
          workspaceDir: cwd,
          scene,
          officialDrc,
        });
        sendJson(200, { ok: true, ...report });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/rust-core/status' && req.method === 'GET') {
      const payload = { ok: true, ...getRustCoreStatus() };
      sendJson(
        200,
        isStrictAnonymousHealthCaller(serverCtx, req)
          ? { ...(redactHealthPaths(payload) as Record<string, unknown>), mode: 'health_summary', authenticated: false }
          : payload,
      );
      return true;
    }

    if (urlPath === '/api/eda/neural/status' && req.method === 'GET') {
      const payload = {
        ok: true,
        ...getNeuralModelStatus(),
        senseRustReady: getRustCoreStatus().available,
      };
      sendJson(
        200,
        isStrictAnonymousHealthCaller(serverCtx, req)
          ? { ...(redactHealthPaths(payload) as Record<string, unknown>), mode: 'health_summary', authenticated: false }
          : payload,
      );
      return true;
    }

    if (urlPath === '/api/eda/neural/reload' && req.method === 'POST') {
      try {
        const status = await reloadNeuralModelRegistryFromConfig();
        sendJson(200, {
          ok: true,
          ...status,
          senseRustReady: getRustCoreStatus().available,
        });
      } catch (e) {
        sendJson(500, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/neural/test' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rawModelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
        if (rawModelId && !(NEURAL_MODEL_IDS as readonly string[]).includes(rawModelId)) {
          sendJson(400, { ok: false, error: `未知神经模型 ID: ${rawModelId}` });
          return true;
        }
        const modelId = rawModelId ? (rawModelId as NeuralModelId) : undefined;
        const result = await testNeuralRuntime(modelId ? { modelId } : undefined);
        sendJson(200, { ...result });
      } catch (e) {
        const statusCode = e instanceof InvalidJsonBodyError ? 400 : 500;
        sendJson(statusCode, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
  return false;
}
