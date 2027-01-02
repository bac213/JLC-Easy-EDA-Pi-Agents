// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { requestObject, requestString } from '../httpHelpers.js';
import { migrateLayoutGateTicket } from '../pcbRouteHelpers.js';
import { assertWorkOrderMatchesLocked, capturePcbSceneReadOnly, executeWorkOrderWithGate, scenePartToPlacerPart } from '../../pcb/layoutService.js';
import { readPcbBrief } from '../../pcb/briefStore.js';
import { getCachedLatestMacroDraft } from '../../pcb/floorplanService.js';
import { CANONICAL_AGENT_ROLES, readHeaderValue } from '../../runtime/agentIdentity.js';
import { normalizeBoardPartitionKey, PcbGateScheduler, resolveAndVerifyBoardRevisionInput, validateSceneMatchesIdentity } from '../../scheduler/pcbGateScheduler.js';
import { buildBriefModulesFromPcbBrief, buildPcbBaselineFromScene, coerceMacroWorkOrder, normalizeRef, runWorkOrderReconcileSuite, type ModuleWorkOrder, type WorkOrderReconcileSuiteInput } from '../../pcb/macroWorkOrder.js';
import { planPassiveArrayLayout, type PassiveArrayLayoutOptions, type PlacerNet, type PlacerPart } from '../../pcb/passiveArrayPlacer.js';

export async function handlePcbGateLayoutRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { options, withCanvasLock, layoutGateTickets, revokedLayoutGateTickets, pcbGateRegistry, bridge, resolveWorkspaceForProject, pcbLayout, chatProposals, PCB_GATE_STATUS_ROLES, PCB_GATE_ACTION_POLICIES } = serverCtx;
  const { req, res, urlPath, readJsonBody, resolvePcbBoardIdentity, sendJson, enforceAgentRbac } = reqCtx;

    if (urlPath === '/api/eda/pcb/workorder/reconcile' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['audit', 'pcb_handoff', 'pcb_floorplan', 'general'], body }).ok) {
          return true;
        }
        const effectiveInput: WorkOrderReconcileSuiteInput = {
          ...(body as unknown as WorkOrderReconcileSuiteInput),
        };
        const explicitCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined;
        const allowAutoCapture =
          body.auto_capture === true || (Boolean(explicitCwd) && body.auto_capture !== false);
        const autoCaptured = { briefModules: false, pcbScene: false };
        let capturedSceneTarget:
          | { project?: string; pcb?: string; revision?: string }
          | undefined;

        if (allowAutoCapture) {
          const cwd = explicitCwd || resolveWorkspaceForProject();
          const hasWorkOrdersOnly =
            Array.isArray(effectiveInput.workOrders) &&
            effectiveInput.workOrders.length > 0 &&
            effectiveInput.briefModules === undefined &&
            effectiveInput.pcbParts === undefined;

          if (!hasWorkOrdersOnly && effectiveInput.briefModules === undefined && cwd) {
            const brief = readPcbBrief(cwd);
            if (brief && brief.modules.length > 0) {
              effectiveInput.briefModules = buildBriefModulesFromPcbBrief(brief);
              autoCaptured.briefModules = true;
            }
          }

          const needSceneForBrief =
            effectiveInput.briefModules !== undefined && effectiveInput.pcbParts === undefined;
          const needSceneForPartition =
            Array.isArray(effectiveInput.workOrders) &&
            effectiveInput.workOrders.length > 0 &&
            (effectiveInput.boardRefs === undefined || effectiveInput.boardOutline === undefined);

          if (needSceneForBrief || needSceneForPartition) {
            try {
              const requestedSession =
                typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
              const snap = await capturePcbSceneReadOnly(
                options.pcbCliOverride ?? bridge,
                withCanvasLock,
                requestedSession,
                cwd ?? options.workspaceDir,
              );
              const baseline = buildPcbBaselineFromScene(snap.scene);
              capturedSceneTarget = snap.scene.target;
              autoCaptured.pcbScene = true;
              if (needSceneForBrief) {
                effectiveInput.pcbParts = baseline.pcbParts;
                if (effectiveInput.pcbNets === undefined) {
                  effectiveInput.pcbNets = baseline.pcbNets;
                }
              }
              if (needSceneForPartition) {
                if (effectiveInput.boardRefs === undefined) {
                  effectiveInput.boardRefs = baseline.boardRefs;
                }
                if (effectiveInput.boardOutline === undefined) {
                  effectiveInput.boardOutline = baseline.boardOutline;
                }
              }
            } catch (captureErr) {
              if (body.auto_capture === true) {
                const msg = captureErr instanceof Error ? captureErr.message : String(captureErr);
                sendJson(400, {
                  ok: false,
                  status: 'no_baseline',
                  reconcileStatus: 'no_baseline',
                  partitionStatus: needSceneForPartition ? 'no_baseline' : 'not_run',
                  reconcile: null,
                  partition: null,
                  error: `自动采集 live PCB 实板基准失败：${msg}（请确认已在嘉立创 EDA 打开目标 PCB 文档且边框层 Layer 11 已形成有效闭合板框）`,
                });
                return true;
              }
              // Otherwise fall through to deterministic not_run / no_baseline response
            }
          }
        }

        const suite = runWorkOrderReconcileSuite(effectiveInput);
        if (suite.status === 'not_run' || suite.status === 'no_baseline') {
          sendJson(400, { ...suite, ok: false });
          return true;
        }
        const idObj =
          body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
            ? (body.identity as Record<string, unknown>)
            : undefined;
        const gateIdObj =
          body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
            ? (body.gateIdentity as Record<string, unknown>)
            : undefined;
        const hasIdentity = Boolean(
          idObj ||
            gateIdObj ||
            capturedSceneTarget ||
            (typeof body.projectUuid === 'string' && body.projectUuid.trim()) ||
            (typeof body.pcbUuid === 'string' && body.pcbUuid.trim()) ||
            (typeof body.workspacePath === 'string' && body.workspacePath.trim()) ||
            (typeof body.cwd === 'string' && body.cwd.trim()),
        );
        let verifiedWorkOrdersMeta: Record<string, unknown> | undefined;
        if (
          suite.status === 'passed' &&
          hasIdentity &&
          Array.isArray(effectiveInput.workOrders) &&
          effectiveInput.workOrders.length > 0
        ) {
          const revCheck = resolveAndVerifyBoardRevisionInput({
            top: body.boardRevision,
            identity: idObj?.boardRevision,
            gateIdentity: gateIdObj?.boardRevision,
          });
          if (!revCheck.ok) {
            sendJson(409, { ...suite, ok: false, code: revCheck.code, error: revCheck.error });
            return true;
          }
          const identity = resolvePcbBoardIdentity(body, undefined, capturedSceneTarget);
          const rec = pcbGateRegistry.recordVerifiedWorkOrders(
            identity,
            effectiveInput.workOrders as ModuleWorkOrder[],
            {
              ...(revCheck.boardRevision ? { boardRevision: revCheck.boardRevision } : {}),
              source: 'workorder_reconcile',
            },
          );
          if (!rec.ok) {
            sendJson(409, {
              ...suite,
              ok: false,
              code: rec.code,
              error: rec.error ?? '已核验工单登记被 PCB 门禁拒绝',
            });
            return true;
          }
          verifiedWorkOrdersMeta = {
            partitionKey: normalizeBoardPartitionKey(identity),
            verifiedWorkOrdersHash: rec.verifiedWorkOrdersHash,
            boardRevision: rec.boardRevision,
          };
        }
        sendJson(200, {
          ...suite,
          ...(autoCaptured.briefModules || autoCaptured.pcbScene ? { auto_captured: autoCaptured } : {}),
          ...(verifiedWorkOrdersMeta ? { verifiedWorkOrders: verifiedWorkOrdersMeta } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/passive-array/plan' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_layout', 'general'], body, checkModuleScope: true }).ok) {
          return true;
        }
        const autoCapture = body.auto_capture !== false;
        let workOrder =
          body.workOrder && typeof body.workOrder === 'object' && !Array.isArray(body.workOrder)
            ? (body.workOrder as ModuleWorkOrder)
            : null;
        let parts = Array.isArray(body.parts) ? (body.parts as PlacerPart[]) : null;
        let nets = Array.isArray(body.nets) ? (body.nets as PlacerNet[]) : [];
        const autoCaptured = { workOrder: false, parts: false, nets: false };

        if (!workOrder && autoCapture) {
          const targetModuleId =
            (typeof body.moduleId === 'string' && body.moduleId.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            '';
          if (targetModuleId) {
            const identity = resolvePcbBoardIdentity(body);
            const sched = pcbGateRegistry.get(identity);
            const locked = sched?.getLockedMacroWorkOrder(targetModuleId) ?? null;
            if (locked) {
              workOrder = locked;
              autoCaptured.workOrder = true;
            }
          }
        }

        if (workOrder && !parts && autoCapture) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          try {
            const snap = await capturePcbSceneReadOnly(
              options.pcbCliOverride ?? bridge,
              withCanvasLock,
              requestedSession,
              typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir,
            );
            const normWo = coerceMacroWorkOrder(workOrder as unknown as Record<string, unknown>);
            const allowedRefs = new Set([
              ...normWo.refs.map(normalizeRef),
              ...normWo.dnpRefs.map(normalizeRef),
            ]);
            const dnpSet = new Set(normWo.dnpRefs.map(normalizeRef));
            const capturedParts = snap.scene.parts
              .filter((p) => allowedRefs.has(normalizeRef(p.ref)))
              .map((p) => scenePartToPlacerPart(p, dnpSet));
            if (capturedParts.length > 0) {
              parts = capturedParts;
              autoCaptured.parts = true;
              if (nets.length === 0) {
                const netMap = new Map<string, Array<{ ref: string; pin: string }>>();
                for (const part of capturedParts) {
                  for (const pin of part.pins) {
                    if (!pin.net) continue;
                    const arr = netMap.get(pin.net) ?? [];
                    arr.push({ ref: part.ref, pin: pin.number });
                    netMap.set(pin.net, arr);
                  }
                }
                nets = Array.from(netMap.entries()).map(([name, pinList]) => ({ name, pins: pinList }));
                autoCaptured.nets = true;
              }
            }
          } catch {
            /* fall through to strict 400 when live PCB session is unavailable */
          }
        }

        if (!workOrder || !parts) {
          sendJson(400, { ok: false, error: '缺少 workOrder 或 parts 参数' });
          return true;
        }
        const result = planPassiveArrayLayout(
          workOrder,
          parts,
          nets,
          (body.options as PassiveArrayLayoutOptions | undefined) ?? {},
        );
        if (!result.ok) {
          sendJson(422, {
            ok: false,
            error: result.message,
            result,
            ...(autoCaptured.workOrder || autoCaptured.parts ? { auto_captured: autoCaptured } : {}),
          });
          return true;
        }
        sendJson(200, {
          ok: true,
          result,
          ...(autoCaptured.workOrder || autoCaptured.parts ? { auto_captured: autoCaptured } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/gate/status' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'GET') {
          if (!enforceAgentRbac({ allowedRoles: PCB_GATE_STATUS_ROLES, query: reqUrl.searchParams }).ok) {
            return true;
          }
          const identity = resolvePcbBoardIdentity(undefined, reqUrl.searchParams);
          const sched =
            pcbGateRegistry.get(identity) ??
            new PcbGateScheduler({ identity, boardRevision: identity.boardRevision });
          const partitionKey = normalizeBoardPartitionKey(sched.identity);
          sendJson(200, {
            ok: true,
            partitionKey,
            snapshot: sched.getSnapshot(),
            gates: {
              floorplan: sched.canStartFloorplan(),
              trunkRouting: sched.canStartTrunkRouting(),
              finalReview: sched.canStartFinalReview(),
            },
            ...(reqUrl.searchParams.get('list') === '1'
              ? { partitions: pcbGateRegistry.listPartitions() }
              : {}),
          });
          return true;
        }

        const body = await readJsonBody();
        const identity = resolvePcbBoardIdentity(body, reqUrl.searchParams);
        const existingMatched = pcbGateRegistry.get(identity);
        const partitionKey = existingMatched
          ? normalizeBoardPartitionKey(existingMatched.identity)
          : normalizeBoardPartitionKey(identity);
        if (body.action === undefined) {
          if (!enforceAgentRbac({ allowedRoles: PCB_GATE_STATUS_ROLES, body, query: reqUrl.searchParams }).ok) {
            return true;
          }
          const sched =
            existingMatched ??
            new PcbGateScheduler({ identity, boardRevision: identity.boardRevision });
          sendJson(200, {
            ok: true,
            partitionKey,
            snapshot: sched.getSnapshot(),
            gates: {
              floorplan: sched.canStartFloorplan(),
              trunkRouting: sched.canStartTrunkRouting(),
              finalReview: sched.canStartFinalReview(),
            },
          });
          return true;
        }

        if (typeof body.action !== 'string') {
          sendJson(400, { ok: false, error: 'action 必须为非空字符串', partitionKey });
          return true;
        }
        const action = body.action.trim();
        if (action === 'record_verified_workorders') {
          const existing = pcbGateRegistry.get(identity) ?? new PcbGateScheduler({ identity });
          sendJson(403, {
            ok: false,
            code: 'forbidden_internal_action',
            error:
              '禁止从公开接口调用内部动作 record_verified_workorders；工单核验摘要仅可由服务端 /api/eda/pcb/floorplan/draft (lockable=true) 或 /api/eda/pcb/workorder/reconcile (status=passed) 内部登记',
            partitionKey,
            actionResult: {
              ok: false,
              code: 'forbidden_internal_action',
              phase: existing.getSnapshot().phase,
              error: '禁止从公开接口调用内部动作 record_verified_workorders',
            },
            snapshot: existing.getSnapshot(),
            gates: {
              floorplan: existing.canStartFloorplan(),
              trunkRouting: existing.canStartTrunkRouting(),
              finalReview: existing.canStartFinalReview(),
            },
          });
          return true;
        }
        if (action === 'status') {
          if (!enforceAgentRbac({ allowedRoles: PCB_GATE_STATUS_ROLES, body, query: reqUrl.searchParams }).ok) {
            return true;
          }
          const sched =
            existingMatched ??
            new PcbGateScheduler({ identity, boardRevision: identity.boardRevision });
          sendJson(200, {
            ok: true,
            partitionKey: normalizeBoardPartitionKey(sched.identity),
            snapshot: sched.getSnapshot(),
            gates: {
              floorplan: sched.canStartFloorplan(),
              trunkRouting: sched.canStartTrunkRouting(),
              finalReview: sched.canStartFinalReview(),
            },
          });
          return true;
        }
        const actionPolicy = PCB_GATE_ACTION_POLICIES[action];
        if (
          !enforceAgentRbac({
            allowedRoles: actionPolicy ? actionPolicy.allowedRoles : CANONICAL_AGENT_ROLES,
            body,
            query: reqUrl.searchParams,
            checkModuleScope: actionPolicy?.checkModuleScope,
          }).ok
        ) {
          return true;
        }
        if (action !== 'sync_board_revision') {
          const idObj =
            body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
              ? (body.identity as Record<string, unknown>)
              : undefined;
          const gateIdObj =
            body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
              ? (body.gateIdentity as Record<string, unknown>)
              : undefined;
          const payloadObj =
            body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
              ? (body.payload as Record<string, unknown>)
              : undefined;
          const queryRev = reqUrl.searchParams.get('boardRevision') ?? undefined;
          const revPreCheck = resolveAndVerifyBoardRevisionInput({
            top: body.boardRevision,
            identity: idObj?.boardRevision,
            gateIdentity: gateIdObj?.boardRevision,
            payload: payloadObj?.boardRevision,
            argIdentity: queryRev ? { ...identity, boardRevision: queryRev } : identity,
          });
          if (!revPreCheck.ok) {
            const existing = pcbGateRegistry.get(identity) ?? new PcbGateScheduler({ identity });
            sendJson(409, {
              ok: false,
              code: revPreCheck.code,
              error: revPreCheck.error,
              partitionKey,
              actionResult: { ok: false, code: revPreCheck.code, error: revPreCheck.error },
              snapshot: existing.getSnapshot(),
              gates: {
                floorplan: existing.canStartFloorplan(),
                trunkRouting: existing.canStartTrunkRouting(),
                finalReview: existing.canStartFinalReview(),
              },
            });
            return true;
          }
        }
        if (action === 'lock_floorplan' || action === 'lock_macro_workorders') {
          const draftObj =
            body.draft && typeof body.draft === 'object' && !Array.isArray(body.draft)
              ? (body.draft as Record<string, unknown>)
              : undefined;
          if (body.lockable === false || draftObj?.lockable === false) {
            const sched = pcbGateRegistry.getOrCreate(identity);
            sendJson(409, {
              ok: false,
              code: 'draft_not_lockable',
              error: '整板宏规划草案 lockable=false，禁止锁单',
              partitionKey,
              actionResult: { ok: false, code: 'draft_not_lockable', error: '整板宏规划草案 lockable=false，禁止锁单' },
              snapshot: sched.getSnapshot(),
              gates: {
                floorplan: sched.canStartFloorplan(),
                trunkRouting: sched.canStartTrunkRouting(),
                finalReview: sched.canStartFinalReview(),
              },
            });
            return true;
          }
          // Support `use_latest_draft: true` on `lock_floorplan` so agents never have to re-paste offloaded workOrders
          const hasExplicitWorkOrders =
            Array.isArray(body.workOrders) ||
            (body.payload && typeof body.payload === 'object' && Array.isArray((body.payload as Record<string, unknown>).workOrders));
          if (!hasExplicitWorkOrders && body.use_latest_draft === true && identity.workspacePath) {
            const cached = getCachedLatestMacroDraft(identity.workspacePath, {
              projectUuid: existingMatched?.identity.projectUuid ?? identity.projectUuid,
              pcbUuid: existingMatched?.identity.pcbUuid ?? identity.pcbUuid,
              boardRevision: identity.boardRevision,
            });
            if (cached && cached.lockable === true && cached.workOrders.length > 0) {
              body.workOrders = cached.workOrders;
            }
          }
        }

        const exec = pcbGateRegistry.executeAction(identity, action, body);
        const sched = pcbGateRegistry.getOrCreate(identity);
        const gates = {
          floorplan: sched.canStartFloorplan(),
          trunkRouting: sched.canStartTrunkRouting(),
          finalReview: sched.canStartFinalReview(),
        };
        if (!exec.ok) {
          const errMsg = exec.actionResult.error ?? 'PCB 门禁动作执行失败';
          const errCode = typeof exec.actionResult.code === 'string' ? exec.actionResult.code : undefined;
          if (errCode === 'forbidden_internal_action') {
            sendJson(403, {
              ok: false,
              code: errCode,
              error: errMsg,
              partitionKey: exec.partitionKey,
              actionResult: exec.actionResult,
              snapshot: exec.snapshot,
              gates,
            });
            return true;
          }
          const isGateConflictCode =
            errCode !== undefined &&
            (errCode === 'board_revision_mismatch' ||
              errCode === 'dispatch_epoch_mismatch' ||
              errCode === 'unverified_work_orders' ||
              errCode === 'invalid_work_orders' ||
              errCode === 'missing_digest_artifact' ||
              errCode === 'missing_trunk_summary_artifact' ||
              errCode === 'missing_drc_report' ||
              errCode === 'missing_drc_report_artifact' ||
              errCode === 'module_not_awaiting_digest' ||
              errCode === 'unconfirmed_layout_execution' ||
              errCode === 'invalid_artifact_content' ||
              errCode === 'invalid_drc_report_content' ||
              errCode === 'drc_report_failed_or_mismatch' ||
              errCode === 'zero_move_not_allowed' ||
              errCode === 'client_confirm_claim_forbidden' ||
              errCode === 'readback_not_verified' ||
              errCode.includes('mismatch') ||
              errCode.includes('missing_') ||
              errCode.includes('empty_') ||
              errCode.includes('invalid_') ||
              errCode.includes('drc_report_') ||
              errCode.includes('zero_move_') ||
              errCode.includes('client_confirm_') ||
              errCode.includes('readback_') ||
              errCode.includes('unverified') ||
              errCode.includes('artifact') ||
              errCode.includes('not_awaiting') ||
              errCode.includes('unconfirmed') ||
              errCode.includes('required'));
          const isBadInput =
            !isGateConflictCode &&
            (errMsg.includes('未知的 PCB 门禁动作') ||
              errMsg.includes('缺少 ') ||
              errMsg.includes('必须为'));
          sendJson(isBadInput ? 400 : 409, {
            ok: false,
            ...(errCode ? { code: errCode } : {}),
            error: errMsg,
            partitionKey: exec.partitionKey,
            actionResult: exec.actionResult,
            snapshot: exec.snapshot,
            gates,
          });
          return true;
        }
        sendJson(200, {
          ok: true,
          partitionKey: exec.partitionKey,
          actionResult: exec.actionResult,
          snapshot: exec.snapshot,
          gates,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/layout') {
      // Server-to-server only. Do not inherit the legacy wildcard CORS policy.
      res.removeHeader('Access-Control-Allow-Origin');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'POST' || req.headers.origin !== undefined || req.headers['x-pinion-pcb'] !== '1' ||
          !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
        sendJson(403, { ok: false, error: '仅接受 Pinion 本地请求' });
        return true;
      }
      let layoutAction = '?';
      try {
        const bodyObj = requestObject(await readJsonBody());
        layoutAction = typeof bodyObj.action === 'string' ? bodyObj.action : '?';
        if (bodyObj.action === 'adoptProposal') {
          if (Object.keys(bodyObj).some((k) => !['action', 'ticket', 'proposalId'].includes(k))) {
            throw new Error('不接受额外参数或外部位移');
          }
          const ticket = requestString(bodyObj.ticket, 'ticket').trim();
          const proposalId = requestString(bodyObj.proposalId, 'proposalId').trim();
          const proposal = chatProposals.get(proposalId);
          if (!proposal || proposal.ticket !== ticket || !proposal.planSnapshot) {
            throw new Error('该候选方案已过期或与当前预览票据不匹配，请重新生成');
          }
          const result = pcbLayout.adoptProposalPlan(
            ticket,
            proposal.planSnapshot as Parameters<typeof pcbLayout.adoptProposalPlan>[1],
            proposal.edit,
          );
          if (typeof result.ticket === 'string') migrateLayoutGateTicket(serverCtx, ticket, result.ticket);
          chatProposals.markApplied(proposal.id);
          sendJson(200, { ok: true, ...result });
          return true;
        }

        const GATE_META_KEYS = new Set([
          'moduleId',
          'dispatchEpoch',
          'identity',
          'gateIdentity',
          'workspacePath',
          'cwd',
          'projectUuid',
          'pcbUuid',
          'boardRevision',
          'digestPath',
          'autoCompleteDigest',
          'enforceGate',
          'confirmVerified',
          'zeroMoveVerified',
          'gateContext',
        ]);
        const stripGateMeta = (src: Record<string, unknown>): Record<string, unknown> => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(src)) {
            if (!GATE_META_KEYS.has(k)) out[k] = v;
          }
          return out;
        };
        const layoutIdObj =
          bodyObj.identity && typeof bodyObj.identity === 'object' && !Array.isArray(bodyObj.identity)
            ? (bodyObj.identity as Record<string, unknown>)
            : undefined;
        const layoutGateIdObj =
          bodyObj.gateIdentity && typeof bodyObj.gateIdentity === 'object' && !Array.isArray(bodyObj.gateIdentity)
            ? (bodyObj.gateIdentity as Record<string, unknown>)
            : undefined;
        const revResolved = resolveAndVerifyBoardRevisionInput({
          top: bodyObj.boardRevision,
          identity: layoutIdObj?.boardRevision,
          gateIdentity: layoutGateIdObj?.boardRevision,
        });
        if (!revResolved.ok) {
          sendJson(409, { ok: false, code: revResolved.code, error: revResolved.error });
          return true;
        }
        const boardRevision = revResolved.boardRevision;
        const rawDigestPath =
          typeof bodyObj.digestPath === 'string' && bodyObj.digestPath.trim()
            ? bodyObj.digestPath.trim()
            : undefined;
        const isLayoutGateConflictError = (msg: string): boolean =>
          msg.includes('work_order_mismatch_locked') ||
          msg.includes('work_order_hash_mismatch') ||
          msg.includes('scene_identity_mismatch') ||
          msg.includes('missing_scene_target') ||
          msg.includes('board_revision_mismatch') ||
          msg.includes('dispatch_epoch_mismatch') ||
          msg.includes('gate_partition_missing') ||
          msg.includes('gate_phase_invalid') ||
          msg.includes('gate_module_') ||
          msg.includes('P2 门禁拦截') ||
          msg.includes('门禁预检拦截') ||
          msg.includes('预览已过期或已撤销') ||
          msg.includes('预览已过期或已使用') ||
          msg.includes('正在布局') ||
          msg.includes('已达并发上限') ||
          msg.includes('未找到已锁定工单') ||
          msg.includes('尚未锁单');

        if (bodyObj.action === 'executeWorkOrder') {
          const moduleId = requestString(bodyObj.moduleId, 'moduleId').trim();
          let scene: Parameters<typeof executeWorkOrderWithGate>[0]['scene'] | null =
            bodyObj.scene && typeof bodyObj.scene === 'object' && !Array.isArray(bodyObj.scene)
              ? (bodyObj.scene as Parameters<typeof executeWorkOrderWithGate>[0]['scene'])
              : null;
          if (!scene) {
            const requestedSession =
              typeof bodyObj.session === 'string' && bodyObj.session.trim()
                ? bodyObj.session.trim()
                : undefined;
            const snap = await capturePcbSceneReadOnly(
              options.pcbCliOverride ?? bridge,
              withCanvasLock,
              requestedSession,
              (typeof bodyObj.cwd === 'string' && bodyObj.cwd.trim() ? bodyObj.cwd.trim() : resolveWorkspaceForProject()) ??
                options.workspaceDir,
            );
            scene = snap.scene;
          }
          const hasExplicitIdentity = Boolean(
            layoutIdObj ||
              layoutGateIdObj ||
              (typeof bodyObj.projectUuid === 'string' && bodyObj.projectUuid.trim()) ||
              (typeof bodyObj.pcbUuid === 'string' && bodyObj.pcbUuid.trim()),
          );
          if (hasExplicitIdentity) {
            const explicitIdentity = resolvePcbBoardIdentity(bodyObj);
            const explicitSceneCheck = validateSceneMatchesIdentity(scene, explicitIdentity);
            if (!explicitSceneCheck.ok) {
              sendJson(409, {
                ok: false,
                code: explicitSceneCheck.code,
                error: explicitSceneCheck.error,
                partitionKey: normalizeBoardPartitionKey(explicitIdentity),
              });
              return true;
            }
          }
          const identity = resolvePcbBoardIdentity(bodyObj, undefined, scene.target);
          const partitionKey = normalizeBoardPartitionKey(identity);
          const sched = pcbGateRegistry.get(identity);
          if (!sched) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：当前板分片尚未锁定工单 ${moduleId}`,
              partitionKey,
            });
            return true;
          }
          const schedSceneCheck = validateSceneMatchesIdentity(scene, sched.identity);
          if (!schedSceneCheck.ok) {
            sendJson(409, {
              ok: false,
              code: schedSceneCheck.code,
              error: schedSceneCheck.error,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return true;
          }
          const lockedOrder = sched.getLockedMacroWorkOrder(moduleId);
          if (!lockedOrder) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：未找到已锁定工单 ${moduleId}`,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return true;
          }
          const suppliedWorkOrder =
            bodyObj.workOrder && typeof bodyObj.workOrder === 'object' && !Array.isArray(bodyObj.workOrder)
              ? (bodyObj.workOrder as ModuleWorkOrder)
              : undefined;
          if (suppliedWorkOrder) {
            const woMatch = assertWorkOrderMatchesLocked(suppliedWorkOrder, lockedOrder);
            if (!woMatch.ok) {
              sendJson(409, {
                ok: false,
                code: woMatch.code,
                error: woMatch.error,
                partitionKey,
                snapshot: sched.getSnapshot(),
              });
              return true;
            }
          }
          // V2-P0-05: Never forward untrusted HTTP confirmVerified/zeroMoveVerified flags!
          const gateRes = await executeWorkOrderWithGate({
            scheduler: sched,
            scene,
            moduleId,
            ...(suppliedWorkOrder ? { workOrder: suppliedWorkOrder } : {}),
            ...(boardRevision ? { boardRevision } : {}),
            ...(rawDigestPath ? { digestPath: rawDigestPath } : {}),
            ...(typeof bodyObj.autoCompleteDigest === 'boolean'
              ? { autoCompleteDigest: bodyObj.autoCompleteDigest }
              : {}),
            ...(bodyObj.dispatchOptions &&
            typeof bodyObj.dispatchOptions === 'object' &&
            !Array.isArray(bodyObj.dispatchOptions)
              ? {
                  dispatchOptions: bodyObj.dispatchOptions as Parameters<
                    typeof executeWorkOrderWithGate
                  >[0]['dispatchOptions'],
                }
              : {}),
          });
          sendJson(gateRes.ok ? 200 : 409, {
            ...gateRes,
            partitionKey,
            snapshot: sched.getSnapshot(),
          });
          return true;
        }

        const hasWorkOrderContext =
          bodyObj.action === 'preview' &&
          (bodyObj.workOrder !== undefined ||
            (typeof bodyObj.moduleId === 'string' && bodyObj.moduleId.trim().length > 0));
        if (hasWorkOrderContext) {
          const forwardedBody = stripGateMeta(bodyObj);
          const rawWorkOrder =
            bodyObj.workOrder && typeof bodyObj.workOrder === 'object' && !Array.isArray(bodyObj.workOrder)
              ? (bodyObj.workOrder as Record<string, unknown>)
              : undefined;
          const targetModuleId =
            (typeof bodyObj.moduleId === 'string' && bodyObj.moduleId.trim()) ||
            (rawWorkOrder && typeof rawWorkOrder.moduleId === 'string' ? rawWorkOrder.moduleId.trim() : '');
          const identity = resolvePcbBoardIdentity(bodyObj);
          const partitionKey = normalizeBoardPartitionKey(identity);
          if (!targetModuleId) {
            sendJson(400, {
              ok: false,
              error: '携带 workOrder/moduleId 时必须提供有效的 moduleId',
              partitionKey,
            });
            return true;
          }
          const sched = pcbGateRegistry.get(identity);
          if (!sched) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：当前板分片尚未锁定工单 ${targetModuleId}`,
              partitionKey,
            });
            return true;
          }
          const lockedOrder = sched.getLockedMacroWorkOrder(targetModuleId);
          if (!lockedOrder) {
            sendJson(409, {
              ok: false,
              code: 'work_order_not_locked',
              error: `P2 门禁拦截：未找到已锁定工单 ${targetModuleId}`,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return true;
          }
          if (rawWorkOrder) {
            const woMatch = assertWorkOrderMatchesLocked(rawWorkOrder, lockedOrder);
            if (!woMatch.ok) {
              sendJson(409, {
                ok: false,
                code: woMatch.code,
                error: woMatch.error,
                partitionKey,
                snapshot: sched.getSnapshot(),
              });
              return true;
            }
          }
          const rawEpoch =
            typeof bodyObj.dispatchEpoch === 'number' && Number.isInteger(bodyObj.dispatchEpoch) && bodyObj.dispatchEpoch > 0
              ? bodyObj.dispatchEpoch
              : typeof req.headers['x-eda-dispatch-epoch'] === 'string' && /^\d+$/.test(req.headers['x-eda-dispatch-epoch'].trim())
                ? Number(req.headers['x-eda-dispatch-epoch'].trim())
                : undefined;
          try {
            const resultRec = await pcbLayout.previewWithGate({
              scheduler: sched,
              identity,
              moduleId: targetModuleId,
              ...(boardRevision ? { boardRevision } : {}),
              ...(rawEpoch !== undefined && rawEpoch > 0 ? { dispatchEpoch: rawEpoch } : {}),
              body: forwardedBody,
            });
            const gateInfo =
              resultRec.gate && typeof resultRec.gate === 'object'
                ? (resultRec.gate as { dispatchEpoch?: number; boardRevision?: string })
                : undefined;
            if (typeof resultRec.ticket === 'string' && resultRec.ticket) {
              layoutGateTickets.set(resultRec.ticket, {
                partitionKey,
                identity,
                moduleId: targetModuleId,
                dispatchEpoch: gateInfo?.dispatchEpoch,
                boardRevision: gateInfo?.boardRevision ?? boardRevision,
              });
            }
            sendJson(200, {
              ok: resultRec.ok !== undefined ? resultRec.ok : true,
              ...resultRec,
            });
            return true;
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e);
            console.warn(`[pcb/layout] gated preview module=${targetModuleId} failed: ${errMsg}`);
            sendJson(isLayoutGateConflictError(errMsg) ? 409 : 400, {
              ok: false,
              error: errMsg,
              partitionKey,
              snapshot: sched.getSnapshot(),
            });
            return true;
          }
        }

        const ticketKey = typeof bodyObj.ticket === 'string' ? bodyObj.ticket : '';
        const isConfirmAction = bodyObj.action === 'confirm' || bodyObj.action === 'confirmCombined';
        const revokedGate = ticketKey && isConfirmAction ? revokedLayoutGateTickets.get(ticketKey) : undefined;
        if (revokedGate) {
          sendJson(409, {
            ok: false,
            code: 'ticket_revoked',
            error: `门禁预检拦截：预览票据已因分片 ${revokedGate.partitionKey} ${revokedGate.reason} 失效撤销，未写入`,
            partitionKey: revokedGate.partitionKey,
          });
          return true;
        }
        const trackedGate =
          ticketKey && (isConfirmAction || bodyObj.action === 'cancel')
            ? layoutGateTickets.get(ticketKey)
            : undefined;
        if (trackedGate) {
          const forwardedBody = stripGateMeta(bodyObj);
          const sched = pcbGateRegistry.get(trackedGate.identity);
          const effRev = boardRevision ?? trackedGate.boardRevision;
          if (bodyObj.action === 'cancel') {
            const result = await pcbLayout(forwardedBody);
            layoutGateTickets.delete(ticketKey);
            sched?.failLocalLayout(trackedGate.moduleId, 'user_cancelled_layout', {
              ...(effRev ? { boardRevision: effRev } : {}),
              dispatchEpoch: trackedGate.dispatchEpoch,
            });
            sendJson(200, {
              ok: true,
              ...result,
              ...(sched
                ? {
                    gate: {
                      partitionKey: trackedGate.partitionKey,
                      moduleId: trackedGate.moduleId,
                      dispatchEpoch: trackedGate.dispatchEpoch,
                      phase: sched.getSnapshot().phase,
                    },
                  }
                : {}),
            });
            return true;
          }
          try {
            const result = await pcbLayout.confirmWithGate({
              scheduler: sched,
              boardRevision: effRev,
              body: forwardedBody,
            });
            layoutGateTickets.delete(ticketKey);
            let completionResult: unknown;
            if (sched && rawDigestPath && bodyObj.autoCompleteDigest !== false) {
              completionResult = sched.completeLocalLayout(trackedGate.moduleId, {
                digestPath: rawDigestPath,
                digestExported: true,
                blockedExitPorts: 0,
                ...(effRev ? { boardRevision: effRev } : {}),
                dispatchEpoch: trackedGate.dispatchEpoch,
              });
            }
            sendJson(200, {
              ok: true,
              ...result,
              ...(sched
                ? {
                    gate: {
                      partitionKey: trackedGate.partitionKey,
                      moduleId: trackedGate.moduleId,
                      dispatchEpoch: trackedGate.dispatchEpoch,
                      phase: sched.getSnapshot().phase,
                      ...(completionResult !== undefined
                        ? { completionResult }
                        : { needsDigestExport: true }),
                    },
                  }
                : {}),
            });
            return true;
          } catch (e) {
            const errMsg = e instanceof Error ? e.message : String(e);
            layoutGateTickets.delete(ticketKey);
            const isConflict = isLayoutGateConflictError(errMsg);
            if (!isConflict) {
              sched?.failLocalLayout(trackedGate.moduleId, errMsg, {
                ...(effRev ? { boardRevision: effRev } : {}),
                dispatchEpoch: trackedGate.dispatchEpoch,
              });
            }
            console.warn(`[pcb/layout] gated ${layoutAction} module=${trackedGate.moduleId} failed: ${errMsg}`);
            sendJson(isConflict ? 409 : 400, {
              ok: false,
              error: errMsg,
              partitionKey: trackedGate.partitionKey,
              ...(sched ? { snapshot: sched.getSnapshot() } : {}),
            });
            return true;
          }
        }
        if (ticketKey && isConfirmAction) {
          const existingGateCtx = pcbLayout.getTicketGateContext(ticketKey);
          if (existingGateCtx) {
            const sched = existingGateCtx.identity ? pcbGateRegistry.get(existingGateCtx.identity) : undefined;
            const effRev = boardRevision ?? existingGateCtx.boardRevision;
            try {
              const result = await pcbLayout.confirmWithGate({
                scheduler: sched,
                boardRevision: effRev,
                body: stripGateMeta(bodyObj),
              });
              sendJson(200, { ok: true, ...result });
              return true;
            } catch (e) {
              const errMsg = e instanceof Error ? e.message : String(e);
              sendJson(isLayoutGateConflictError(errMsg) ? 409 : 400, {
                ok: false,
                error: errMsg,
                partitionKey: existingGateCtx.partitionKey,
                ...(sched ? { snapshot: sched.getSnapshot() } : {}),
              });
              return true;
            }
          }
        }

        const result = await pcbLayout(bodyObj);
        if (ticketKey && result && typeof result === 'object' && typeof (result as Record<string, unknown>).ticket === 'string') {
          migrateLayoutGateTicket(serverCtx, ticketKey, String((result as Record<string, unknown>).ticket));
        }
        sendJson(200, { ok: true, ...result });
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        console.warn(`[pcb/layout] action=${layoutAction} failed: ${errMsg}`);
        sendJson(400, { ok: false, error: errMsg });
      }
      return true;
    }
  return false;
}
