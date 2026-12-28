// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { formatMicroJudgeForApi } from '../pcbRouteHelpers.js';
import { SnapCollisionError } from '../../pcb/layoutService.js';
import { editRefs } from '../../pcb/placementEdit.js';
import { inspectPcbConstraintsFile, readPcbConstraintsStrict } from '../../pcb/briefStore.js';
import { formatVoxelMapForLlm, translateGridPartMoves, translateGridRouteHints, type GridPartMoveInput, type GridRouteHintInput } from '../../pcb/voxelPlanService.js';
import { detectLayoutDegradations, diffReviewMetrics, extractReviewMetrics, projectAnchorRelativeGeometry, removePcbConstraints, upsertPcbConstraints, type PcbConstraintsPatch, type PcbConstraintsRemoval } from '../../pcb/localStageService.js';
import { readHeaderValue } from '../../runtime/agentIdentity.js';

export async function handlePcbTrialVoxelRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { agentIdentityRegistry, resolveWorkspaceForProject, pcbLayout, chatProposals } = serverCtx;
  const { req, urlPath, readJsonBody, sendJson, enforceAgentRbac } = reqCtx;

    if (urlPath === '/api/eda/pcb/trial-edit' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket: ticket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
          return true;
        }
        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return true;
        }
        const prior = body.prior === 'before' ? 'before' : undefined;
        const reason = typeof body.reason === 'string' ? body.reason.trim() : undefined;
        const chainFromId =
          typeof body.chain_from_proposal_id === 'string' && body.chain_from_proposal_id.trim()
            ? body.chain_from_proposal_id.trim()
            : undefined;
        const sourceSessionId =
          typeof body.source_session_id === 'string' && body.source_session_id.trim()
            ? body.source_session_id.trim()
            : undefined;

        const parentProposal = chainFromId ? chatProposals.get(chainFromId) : null;
        if (chainFromId) {
          if (!parentProposal || parentProposal.ticket !== ticket || !parentProposal.planSnapshot) {
            sendJson(400, {
              ok: false,
              error: 'chain_from_proposal_id 无效、已过期或不属于当前 ticket',
            });
            return true;
          }
        }
        const priorEdits = parentProposal
          ? parentProposal.edits ?? (parentProposal.edit ? [parentProposal.edit] : [])
          : [];
        if (priorEdits.length >= 16) {
          sendJson(400, { ok: false, error: '单链多步试排最多串联 16 步，请先在工作台采纳阶段成果' });
          return true;
        }

        const sim = await pcbLayout.simulateTicketEdit(
          ticket,
          body.edit,
          prior,
          parentProposal?.planSnapshot as Parameters<typeof pcbLayout.simulateTicketEdit>[3],
        );
        const microJudgeAfterEdit = await pcbLayout
          .evaluateTicketMicroJudge(sim.ticket, sim.plan, {
            compareWithPlan: sim.stepBasePlan,
          })
          .catch(() => null);
        const stepMetricsDiff = diffReviewMetrics(
          extractReviewMetrics(sim.beforeReview),
          extractReviewMetrics(sim.afterReview),
        );
        const cumulativeMetricsDiff = diffReviewMetrics(
          extractReviewMetrics(sim.ticketBaselineReview),
          extractReviewMetrics(sim.afterReview),
        );
        const simPartNames = new Map<string, string>(
          sim.scene.parts.filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
        );
        const beforeDeg = detectLayoutDegradations(sim.beforeReview, sim.brief, sim.constraints, simPartNames);
        const afterDeg = detectLayoutDegradations(sim.afterReview, sim.brief, sim.constraints, simPartNames);
        const edits = [...priorEdits, sim.edit];
        const stepPrefix = edits.length > 1 ? `[${edits.length} 步联动] ` : '';
        const summary =
          `${stepPrefix}${reason || `${sim.anchorRef} 局部试排：${cumulativeMetricsDiff.badges.slice(0, 3).join(' · ')}`}`;

        if (parentProposal) {
          chatProposals.dismiss(parentProposal.id);
        }
        const proposal = chatProposals.add({
          session: sim.session,
          ticket: sim.ticket,
          anchorRef: sim.anchorRef,
          kind: 'trial_edit',
          summary,
          reason,
          edit: sim.edit,
          edits,
          parentProposalId: parentProposal?.id,
          sourceSessionId: sourceSessionId ?? parentProposal?.sourceSessionId,
          planSnapshot: sim.plan,
          pendingCollisionsCount: sim.pendingCollisions.length,
          readyToAdopt: sim.readyToAdopt,
          metricsDiff: cumulativeMetricsDiff,
          warning: sim.warning,
          degradations: afterDeg,
          previewPngBase64: sim.previewPngBase64,
        });
        const workbenchUrl = `/pcb-layout?session=${encodeURIComponent(sim.session)}&proposal=${encodeURIComponent(proposal.id)}`;
        const afterGeom = projectAnchorRelativeGeometry(sim.scene, sim.afterReview);
        const touchedRefs = new Set(editRefs(sim.edit));
        const updated_parts_geometry = afterGeom
          ? sim.afterReview.moves
              .filter((m) => touchedRefs.has(m.ref))
              .map((m) => {
                const g = afterGeom.moves_by_ref.get(m.ref);
                return {
                  ref: m.ref,
                  rotation: m.rotation,
                  mm: Math.round(m.mm * 100) / 100,
                  ...(g ? { center_mm: g.center_mm, size_mm: g.size_mm, bounds_mm: g.bounds_mm } : {}),
                };
              })
          : [];
        sendJson(200, {
          ok: true,
          proposal_id: proposal.id,
          parent_proposal_id: parentProposal?.id ?? null,
          step_count: edits.length,
          session: sim.session,
          ticket: sim.ticket,
          anchor_ref: sim.anchorRef,
          workbench_url: workbenchUrl,
          edit: sim.edit,
          edits,
          updated_parts_geometry,
          ready_to_adopt: sim.readyToAdopt,
          pending_collisions_count: sim.pendingCollisions.length,
          pending_collisions: sim.pendingCollisions,
          summary,
          warning: sim.warning ?? null,
          metrics_diff: cumulativeMetricsDiff,
          step_metrics_diff: stepMetricsDiff,
          degradations_before: beforeDeg,
          degradations_after: afterDeg,
          ...(microJudgeAfterEdit
            ? { micro_judge: formatMicroJudgeForApi(microJudgeAfterEdit.diff ?? microJudgeAfterEdit.report) }
            : {}),
          preview_png_base64: sim.previewPngBase64,
          note: sim.readyToAdopt
            ? '✅ 本步已落位且全部碰撞已清零！方案已满足写板间距规范：可继续链式优化，或调用 eda_pcb_preview_copper({ ticket, proposal_id }) 核验 M4b 同层补引线。'
            : `本步已自由落位（暂存整理中，尚有 ${sim.pendingCollisions.length} 处临时重叠待收尾消除）。请继续传入 chain_from_proposal_id 挪开冲突邻件或按 pending_collisions 中的 nearest_free_offsets_mm 消碰；全部清零后再核验 M4b 补引线。`,
        });
      } catch (e) {
        if (e instanceof SnapCollisionError) {
          sendJson(400, {
            ok: false,
            collision: true,
            status: 'collision_rejected',
            error: e.message,
            failed_step: e.diagnosis?.failedStep ?? null,
            part_geometry: e.diagnosis?.partGeometry ?? null,
            blockers: e.diagnosis?.blockers ?? [],
            nearest_free_offsets_mm: e.diagnosis?.nearestFreeOffsets ?? [],
            note:
              e.diagnosis?.nearestFreeOffsets.length
                ? '沙盒碰撞拒收（未生成候选）。请直接从 nearest_free_offsets_mm 中选用合法 (rightMm, upMm) 偏移，或先用 swap / batch 移开 blockers 中的相邻器件，不要盲猜坐标。'
                : '沙盒碰撞拒收（附近 6mm 无直达空位）。请优先尝试 swap 互换，或先移开 blockers 中的邻件再腾出空间。',
          });
          return true;
        }
        const msg = e instanceof Error ? e.message : String(e);
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /已过期|不存在|失效/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
          : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket ? { latest_ticket: latestTicket } : {}),
        });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/preview-copper' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        const choice =
          body.choice === 'translation' || body.choice === 'before' ? body.choice : 'best';
        const proposalId =
          typeof body.proposal_id === 'string' && body.proposal_id.trim()
            ? body.proposal_id.trim()
            : undefined;
        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return true;
        }
        const targetProposal = proposalId ? chatProposals.get(proposalId) : null;
        if (proposalId && (!targetProposal || targetProposal.ticket !== ticket)) {
          sendJson(400, { ok: false, error: 'proposal_id 无效、已过期或不属于当前 ticket' });
          return true;
        }
        const planOverride =
          targetProposal && targetProposal.planSnapshot
            ? (targetProposal.planSnapshot as Parameters<typeof pcbLayout.previewCopperForPlan>[1])
            : undefined;
        if (planOverride) {
          const remaining = pcbLayout.auditProposalPlan(ticket, planOverride);
          if (remaining.length > 0) {
            sendJson(400, {
              ok: false,
              collisions_remaining: true,
              error: `该候选方案仍有 ${remaining.length} 处临时重叠未消除（${remaining.map((c) => c.ref).slice(0, 4).join('、')}），请先继续链式调整将碰撞清零后再执行 M4b 补引线核验`,
              pending_collisions_count: remaining.length,
              pending_collisions: remaining,
            });
            return true;
          }
        }
        const preview = await pcbLayout.previewCopperForPlan(ticket, planOverride, choice);
        const proposed = preview.segments.filter((s) => s.status === 'proposed');
        const unsupported = preview.segments.filter((s) => s.status === 'unsupported');
        const proposedNets = [...new Set(proposed.map((s) => s.net))];
        const verificationBlocked = Boolean(
          preview.verification &&
            (!preview.verification.complete ||
              !preview.verification.spacingPass ||
              preview.verification.conflicts !== 0),
        );
        if (targetProposal) {
          chatProposals.attachCopper(targetProposal.id, {
            proposedCount: proposed.length,
            unsupportedCount: unsupported.length,
            exits: preview.exits,
            unresolvedExits: preview.unresolvedExits,
            proposedNets,
            widthMm: preview.widthMm,
            checkedAt: Date.now(),
          });
        }
        sendJson(200, {
          ok: true,
          ticket,
          choice: preview.effectiveChoice ?? choice,
          proposal_id: targetProposal?.id ?? null,
          read_only: true,
          rules_mm: {
            width: preview.widthMm,
            pad_clearance: preview.padMm,
            track_clearance: preview.trackMm,
            edge_clearance: preview.edgeMm,
          },
          proposed_count: proposed.length,
          unsupported_count: unsupported.length,
          exits: preview.exits,
          unresolved_exits: preview.unresolvedExits,
          proposed_nets: proposedNets,
          unsupported_items: unsupported.map((s) => ({ net: s.net, reason: s.reason ?? '需人工核实' })),
          ...(preview.verification ? { verification: preview.verification } : {}),
          ...(preview.rescueGate ? { rescue_gate_state: preview.rescueGate.state } : {}),
          verified_clean: Boolean(preview.verifiedClean),
          note: verificationBlocked
            ? `⚠️ Rust 3D 终验未通过（complete=${preview.verification?.complete}, conflicts=${preview.verification?.conflicts ?? preview.verification?.conflictsLowerBound}），未向画布写入铜线。`
            : targetProposal
              ? '已完成该多步试排方案的 3D 实体补引线核验（已同步附加到工作台待审卡片），未向画布写入铜线。'
              : '仅做 3D 实体可核验铜线预估，未向画布写入铜线。',
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
          : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket
            ? {
                latest_ticket: latestTicket,
                hint: '当前工作台已有更新后的 live ticket，可调用 eda_pcb_inspect_selection({ ticket: latest_ticket }) 同步后继续。',
              }
            : {}),
        });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/voxel-map' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        const choice =
          body.choice === 'translation' || body.choice === 'before' ? body.choice : 'best';
        const proposalId =
          typeof body.proposal_id === 'string' && body.proposal_id.trim()
            ? body.proposal_id.trim()
            : undefined;
        const rawCellMm = typeof body.cell_mm === 'number' && Number.isFinite(body.cell_mm) ? body.cell_mm : 0.5;
        const coarseCellNm = Math.round(Math.max(0.25, Math.min(2.0, rawCellMm)) * 1e6);
        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return true;
        }
        const targetProposal = proposalId ? chatProposals.get(proposalId) : null;
        if (proposalId && (!targetProposal || targetProposal.ticket !== ticket)) {
          sendJson(400, { ok: false, error: 'proposal_id 无效、已过期或不属于当前 ticket' });
          return true;
        }
        const planOverride =
          targetProposal && targetProposal.planSnapshot
            ? (targetProposal.planSnapshot as Parameters<typeof pcbLayout.previewCopperForPlan>[1])
            : undefined;
        const preview = await pcbLayout.previewCopperForPlan(ticket, planOverride, choice, {
          withMap: true,
          coarseCellNm,
        });
        if (!preview.coarseMap) {
          sendJson(500, {
            ok: false,
            error: preview.rustError
              ? `Rust 3D 体素引擎执行失败：${preview.rustError}`
              : 'Rust 3D 体素引擎不可用，无法导出三维字符矩阵',
          });
          return true;
        }
        const proposed = preview.segments.filter((s) => s.status === 'proposed');
        const unresolved = preview.segments
          .filter((s) => s.status === 'unsupported')
          .map((s) => ({
            conn: `${s.fromRef}${s.fromPin ? '.' + s.fromPin : ''}->${s.toRef ?? ''}${s.toPin ? '.' + s.toPin : ''}`,
            net: s.net,
            reason: s.reason ?? '需人工核实',
          }));
        const formatted = formatVoxelMapForLlm(preview.coarseMap, {
          proposedTracks: proposed.length,
          proposedVias: preview.vias.length,
          unresolved,
          proposedNets: [...new Set(proposed.map((s) => s.net))],
          activeHintsCount: pcbLayout.getTicketRouteHints(ticket).length,
          segments: preview.segments,
          vias: preview.vias,
          ...(preview.verification ? { verification: preview.verification } : {}),
          ...(preview.rescueGate ? { rescueGate: preview.rescueGate } : {}),
        });
        const voxelJudgePlan = planOverride ?? pcbLayout.resolveTicketPlanForChoice(ticket, choice);
        const voxelMapJudge = await pcbLayout
          .evaluateTicketMicroJudge(ticket, voxelJudgePlan)
          .catch(() => null);
        sendJson(200, {
          ok: true,
          ticket,
          proposal_id: targetProposal?.id ?? null,
          read_only: true,
          ...formatted,
          ...(voxelMapJudge ? { micro_judge: formatMicroJudgeForApi(voxelMapJudge.report) } : {}),
          tip: '结合各层 ASCII 矩阵坐标 (col, row)，调用 eda_pcb_voxel_plan 即可按格挪动器件、为未连通网络涂走线走廊 (corridor) 或指定全层可打孔点 (v -> via)。',
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
          : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket ? { latest_ticket: latestTicket } : {}),
        });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/voxel-plan' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const ticket = typeof body.ticket === 'string' ? body.ticket.trim() : '';
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket: ticket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
          return true;
        }
        const proposalId =
          typeof body.proposal_id === 'string' && body.proposal_id.trim()
            ? body.proposal_id.trim()
            : undefined;
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        const sourceSessionId =
          typeof body.source_session_id === 'string' && body.source_session_id.trim()
            ? body.source_session_id.trim()
            : undefined;
        const rawCellMm = typeof body.cell_mm === 'number' && Number.isFinite(body.cell_mm) ? body.cell_mm : 0.5;
        const coarseCellNm = Math.round(Math.max(0.25, Math.min(2.0, rawCellMm)) * 1e6);
        const clearHints = body.clear_hints === true;
        const rawPartMoves = Array.isArray(body.part_moves) ? (body.part_moves as GridPartMoveInput[]) : [];
        const rawRouteHints = Array.isArray(body.route_hints) ? (body.route_hints as GridRouteHintInput[]) : [];

        if (!ticket) {
          sendJson(400, { ok: false, error: '缺少预览票据 ticket，请先调用 eda_pcb_inspect_selection' });
          return true;
        }
        if (!clearHints && !rawPartMoves.length && !rawRouteHints.length) {
          sendJson(400, {
            ok: false,
            error:
              '请提供 part_moves（建议每次 2~5 颗件，不要同时混塞 route_hints）或单独提供 route_hints / clear_hints: true',
          });
          return true;
        }
        const parentProposal = proposalId ? chatProposals.get(proposalId) : null;
        if (proposalId && (!parentProposal || parentProposal.ticket !== ticket)) {
          sendJson(400, { ok: false, error: 'proposal_id 无效、已过期或不属于当前 ticket' });
          return true;
        }
        const basePlanOverride =
          parentProposal && parentProposal.planSnapshot
            ? (parentProposal.planSnapshot as Parameters<typeof pcbLayout.simulateTicketEdit>[3])
            : undefined;

        // 1. Obtain the exact coarse map coordinate frame matching the current state
        const framePreview = await pcbLayout.previewCopperForPlan(ticket, basePlanOverride, 'best', {
          withMap: true,
          coarseCellNm,
        });
        if (!framePreview.coarseMap) {
          sendJson(500, {
            ok: false,
            error: framePreview.rustError
              ? `Rust 3D 体素引擎执行失败：${framePreview.rustError}`
              : 'Rust 3D 体素引擎不可用',
          });
          return true;
        }
        const frameMap = framePreview.coarseMap;

        // 2. Apply discrete grid part moves if requested (through the exact same non-Klotski staging path)
        let activeProposal = parentProposal;
        let nextPlan = basePlanOverride;
        let pendingCollisions: Awaited<ReturnType<typeof pcbLayout.simulateTicketEdit>>['pendingCollisions'] = [];
        let readyToAdopt = true;
        let metricsDiff: ReturnType<typeof diffReviewMetrics> | undefined;
        let voxelMicroJudge: ReturnType<typeof formatMicroJudgeForApi> | null = null;
        let ranPartEdit = false;

        if (rawPartMoves.length > 0) {
          const ctx = pcbLayout.getTicketContext(ticket);
          if (!ctx) {
            sendJson(400, { ok: false, error: '预览票据已过期，请先调用 eda_pcb_inspect_selection' });
            return true;
          }
          const partCentersByRef = new Map<string, { xNm: number; yNm: number }>();
          const currentMoves = (basePlanOverride ?? ctx.plan).moves;
          for (const m of currentMoves) {
            const p = ctx.scene.parts.find((x) => x.id === m.id);
            if (p) {
              partCentersByRef.set(m.ref.toUpperCase(), {
                xNm: p.xNm + m.dxNm,
                yNm: p.yNm + m.dyNm,
              });
            }
          }
          const edit = translateGridPartMoves(frameMap, rawPartMoves, partCentersByRef);
          if (edit) {
            ranPartEdit = true;
            const sim = await pcbLayout.simulateTicketEdit(ticket, edit, undefined, basePlanOverride);
            nextPlan = sim.plan;
            pendingCollisions = sim.pendingCollisions;
            readyToAdopt = sim.readyToAdopt;
            const judgeRes = await pcbLayout
              .evaluateTicketMicroJudge(ticket, sim.plan, {
                compareWithPlan: basePlanOverride ?? ctx.plan,
              })
              .catch(() => null);
            if (judgeRes) {
              voxelMicroJudge = formatMicroJudgeForApi(judgeRes.diff ?? judgeRes.report);
            }
            const priorEdits = parentProposal?.edits ?? (parentProposal?.edit ? [parentProposal.edit] : []);
            const edits = [...priorEdits, sim.edit];
            const cumulativeMetricsDiff = diffReviewMetrics(
              extractReviewMetrics(sim.ticketBaselineReview),
              extractReviewMetrics(sim.afterReview),
            );
            metricsDiff = cumulativeMetricsDiff;
            const simPartNames = new Map(
              sim.scene.parts.filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
            );
            const afterDeg = detectLayoutDegradations(sim.afterReview, sim.brief, sim.constraints, simPartNames);
            const summary = `${edits.length > 1 ? `[${edits.length} 步联动] ` : ''}${reason || `${sim.anchorRef} 3D 网格规划微调`}`;
            if (parentProposal) chatProposals.dismiss(parentProposal.id);
            activeProposal = chatProposals.add({
              session: sim.session,
              ticket: sim.ticket,
              anchorRef: sim.anchorRef,
              kind: 'trial_edit',
              summary,
              reason,
              edit: sim.edit,
              edits,
              parentProposalId: parentProposal?.id,
              sourceSessionId: sourceSessionId ?? parentProposal?.sourceSessionId,
              planSnapshot: sim.plan,
              pendingCollisionsCount: sim.pendingCollisions.length,
              readyToAdopt: sim.readyToAdopt,
              metricsDiff: cumulativeMetricsDiff,
              warning: sim.warning,
              degradations: afterDeg,
              previewPngBase64: sim.previewPngBase64,
            });
          }
        }

        // Audit collisions whenever an existing `proposal_id` plan is carried forward without a new `simulateTicketEdit`
        if (!ranPartEdit && nextPlan) {
          pendingCollisions = pcbLayout.auditProposalPlan(ticket, nextPlan);
          readyToAdopt = pendingCollisions.length === 0;
        }

        // 3. Apply 3D voxel routing hints (corridors / preferred vias / keepouts) directly to the live ticket
        const translatedHints = translateGridRouteHints(frameMap, rawRouteHints);
        let activeHintsCount = pcbLayout.getTicketRouteHints(ticket).length;
        if (clearHints && translatedHints.length === 0) {
          activeHintsCount = pcbLayout.setTicketRouteHints(ticket, [], 'clear').length;
        } else if (clearHints && translatedHints.length > 0) {
          activeHintsCount = pcbLayout.setTicketRouteHints(ticket, translatedHints, 'replace').length;
        } else if (translatedHints.length > 0) {
          activeHintsCount = pcbLayout.setTicketRouteHints(ticket, translatedHints, 'append').length;
        }

        // 4. Immediately re-run Rust 3D routing + export updated 3D character matrix
        const afterPreview = await pcbLayout.previewCopperForPlan(ticket, nextPlan, 'best', {
          withMap: true,
          coarseCellNm,
        });
        const proposed = afterPreview.segments.filter((s) => s.status === 'proposed');
        const unresolved = afterPreview.segments
          .filter((s) => s.status === 'unsupported')
          .map((s) => ({
            conn: `${s.fromRef}${s.fromPin ? '.' + s.fromPin : ''}->${s.toRef ?? ''}${s.toPin ? '.' + s.toPin : ''}`,
            net: s.net,
            reason: s.reason ?? '需人工核实',
          }));
        const proposedNets = [...new Set(proposed.map((s) => s.net))];

        if (activeProposal && readyToAdopt) {
          chatProposals.attachCopper(activeProposal.id, {
            proposedCount: proposed.length,
            unsupportedCount: unresolved.length,
            exits: afterPreview.exits,
            unresolvedExits: afterPreview.unresolvedExits,
            proposedNets,
            widthMm: afterPreview.widthMm,
            checkedAt: Date.now(),
          });
        }

        const formatted = afterPreview.coarseMap
          ? formatVoxelMapForLlm(afterPreview.coarseMap, {
              proposedTracks: proposed.length,
              proposedVias: afterPreview.vias.length,
              unresolved,
              proposedNets,
              activeHintsCount,
              segments: afterPreview.segments,
              vias: afterPreview.vias,
              ...(afterPreview.verification ? { verification: afterPreview.verification } : {}),
              ...(afterPreview.rescueGate ? { rescueGate: afterPreview.rescueGate } : {}),
            })
          : null;
        const afterVerificationBlocked = Boolean(
          afterPreview.verification &&
            (!afterPreview.verification.complete ||
              !afterPreview.verification.spacingPass ||
              afterPreview.verification.conflicts !== 0),
        );

        sendJson(200, {
          ok: true,
          ticket,
          proposal_id: activeProposal?.id ?? null,
          ready_to_adopt: readyToAdopt,
          pending_collisions_count: pendingCollisions.length,
          pending_collisions: pendingCollisions,
          ...(metricsDiff ? { metrics_diff: metricsDiff } : {}),
          hints_applied: translatedHints.length,
          active_hints_count: activeHintsCount,
          verified_clean: Boolean(afterPreview.verifiedClean),
          ...(voxelMicroJudge ? { micro_judge: voxelMicroJudge } : {}),
          ...(formatted ?? {}),
          note:
            pendingCollisions.length > 0
              ? `已完成 3D 网格规划更新（尚有 ${pendingCollisions.length} 处临时重叠，请继续按网格挪开冲突邻件清零碰撞）。`
              : afterVerificationBlocked
                ? `⚠️ 已完成 3D 网格重算（连通 ${proposed.length} 段，${afterPreview.vias.length} 过孔），但 Rust 终验未通过（complete=${afterPreview.verification?.complete}, conflicts=${afterPreview.verification?.conflicts ?? afterPreview.verification?.conflictsLowerBound}），请根据 rescue_gate/hotspots 调整后再采纳。`
                : unresolved.length === 0
                  ? `✅ 3D 网格规划已生效且全部 ${proposed.length} 段铜线（${afterPreview.vias.length} 过孔）已通过终验 0 冲突连通！工作台「3. 走线」已同步使用本次三维走廊规划。`
                  : `已完成 3D 网格重算：连通 ${proposed.length} 段（${afterPreview.vias.length} 过孔），仍有 ${unresolved.length} 处未连通（已在矩阵标 !），可继续涂 corridor 或在 v 格点放 via 引导。`,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const reqMod = readHeaderValue(req.headers, 'x-eda-module-id') || undefined;
        const latestTicket = /过期|失效|不存在|重新读取/.test(msg)
          ? pcbLayout.getLatestTicketForSession(undefined, reqMod)
          : null;
        sendJson(400, {
          ok: false,
          error: msg,
          ...(latestTicket ? { latest_ticket: latestTicket } : {}),
        });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/constraints' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd')?.trim() || resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(200, { ok: true, cwd: null, constraints: null });
          return true;
        }
        const inspected = inspectPcbConstraintsFile(cwd);
        sendJson(200, {
          ok: true,
          cwd,
          constraints: inspected.constraints,
          ...(inspected.parseError ? { parse_error: inspected.parseError } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/constraints' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        if (!cwd) {
          sendJson(400, { ok: false, error: '缺少工程工作目录 cwd（且当前未检测到活动工程）' });
          return true;
        }
        const action = typeof body.action === 'string' ? body.action : 'read';
        if (action === 'read') {
          const inspected = inspectPcbConstraintsFile(cwd);
          sendJson(200, {
            ok: true,
            cwd,
            constraints: inspected.constraints,
            ...(inspected.parseError ? { parse_error: inspected.parseError } : {}),
          });
          return true;
        }
        if (action === 'upsert') {
          const authCheck = agentIdentityRegistry.resolveRequestIdentity(req.headers);
          const isHumanCaller = authCheck.ok && authCheck.authMode === 'human_ui';
          const existing = readPcbConstraintsStrict(cwd);
          if (!isHumanCaller && Array.isArray(body.locked_refs) && body.locked_refs.length > 0) {
            const humanLocked = new Set(
              (existing?.locked_refs ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.toUpperCase()),
            );
            const conflict = (body.locked_refs as Array<{ ref?: string }>).find(
              (item) => typeof item?.ref === 'string' && humanLocked.has(item.ref.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_lock_protected',
                error: `权限拦截：器件 ${conflict.ref} 由人工锁定 (source=human)，Agent 禁止覆盖或修改`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.net_rules) && body.net_rules.length > 0) {
            const humanNetRules = new Set(
              (existing?.net_rules ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.net.trim().toUpperCase()),
            );
            const conflict = (body.net_rules as Array<{ net?: string }>).find(
              (item) => typeof item?.net === 'string' && humanNetRules.has(item.net.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_net_rule_protected',
                error: `权限拦截：网络规则 ${conflict.net} 由人工设定 (source=human)，Agent 禁止覆盖或修改`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.assembly_clearances) && body.assembly_clearances.length > 0) {
            const humanAsm = new Set(
              (existing?.assembly_clearances ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.assembly_clearances as Array<{ ref?: string }>).find(
              (item) => typeof item?.ref === 'string' && humanAsm.has(item.ref.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：器件 ${conflict.ref} 的装配留空由人工设定 (source=human)，Agent 禁止覆盖或修改`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.protected_exits) && body.protected_exits.length > 0) {
            const humanExits = new Set(
              (existing?.protected_exits ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}::${x.net.trim().toUpperCase()}`),
            );
            const conflict = (body.protected_exits as Array<{ ref?: string; pin?: string; net?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                typeof item?.net === 'string' &&
                humanExits.has(`${item.ref.trim().toUpperCase()}::${item.pin}::${item.net.trim().toUpperCase()}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：受保护出口 ${conflict.ref}.${conflict.pin} (${conflict.net}) 由人工设定 (source=human)，Agent 禁止覆盖`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.priority_targets) && body.priority_targets.length > 0) {
            const humanPrio = new Set(
              (existing?.priority_targets ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.priority_targets as Array<{ ref?: string }>).find(
              (item) => typeof item?.ref === 'string' && humanPrio.has(item.ref.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：优先近脚约束 ${conflict.ref} 由人工设定 (source=human)，Agent 禁止覆盖`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.pin_name_overrides) && body.pin_name_overrides.length > 0) {
            const humanPins = new Set(
              (existing?.pin_name_overrides ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}`),
            );
            const conflict = (body.pin_name_overrides as Array<{ ref?: string; pin?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                humanPins.has(`${item.ref.trim().toUpperCase()}::${item.pin}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：脚名覆写 ${conflict.ref}.${conflict.pin} 由人工设定 (source=human)，Agent 禁止覆盖`,
              });
              return true;
            }
          }
          // Non-human callers never forge `source: 'human'` on non-lock entries (preserves UI-human authority
          // AND prevents an Agent from locking itself out when the user asks to revise a clearance in chat!).
          const sanitizeAgentSource = <T extends { source?: string }>(items: T[], fallback: string): T[] =>
            isHumanCaller
              ? items
              : items.map((item) => ({
                  ...item,
                  source: !item?.source || item.source === 'human' ? fallback : item.source,
                }));
          const patch: PcbConstraintsPatch = {
            ...(body.assembly_sides === 'single_top' || body.assembly_sides === 'double_sided'
              ? { assembly_sides: body.assembly_sides }
              : {}),
            ...(typeof body.default_via_hole_mm === 'number' && Number.isFinite(body.default_via_hole_mm)
              ? { default_via_hole_mm: body.default_via_hole_mm }
              : {}),
            ...(typeof body.default_via_diameter_mm === 'number' && Number.isFinite(body.default_via_diameter_mm)
              ? { default_via_diameter_mm: body.default_via_diameter_mm }
              : {}),
            ...(Array.isArray(body.locked_refs)
              ? { locked_refs: sanitizeAgentSource(body.locked_refs, 'agent') as PcbConstraintsPatch['locked_refs'] }
              : {}),
            ...(Array.isArray(body.assembly_clearances)
              ? {
                  assembly_clearances: sanitizeAgentSource(
                    body.assembly_clearances,
                    'agent',
                  ) as PcbConstraintsPatch['assembly_clearances'],
                }
              : {}),
            ...(Array.isArray(body.protected_exits)
              ? {
                  protected_exits: sanitizeAgentSource(
                    body.protected_exits,
                    'agent',
                  ) as PcbConstraintsPatch['protected_exits'],
                }
              : {}),
            ...(Array.isArray(body.priority_targets)
              ? {
                  priority_targets: sanitizeAgentSource(
                    body.priority_targets,
                    'agent',
                  ) as PcbConstraintsPatch['priority_targets'],
                }
              : {}),
            ...(Array.isArray(body.pin_name_overrides)
              ? {
                  pin_name_overrides: sanitizeAgentSource(
                    body.pin_name_overrides,
                    'brief',
                  ) as PcbConstraintsPatch['pin_name_overrides'],
                }
              : {}),
            ...(Array.isArray(body.net_rules)
              ? { net_rules: sanitizeAgentSource(body.net_rules, 'agent') as PcbConstraintsPatch['net_rules'] }
              : {}),
          };
          const saved = upsertPcbConstraints(cwd, patch);
          sendJson(200, { ok: true, cwd, path: saved.path, constraints: saved.constraints });
          return true;
        }
        if (action === 'remove') {
          const authCheck = agentIdentityRegistry.resolveRequestIdentity(req.headers);
          const isHumanCaller = authCheck.ok && authCheck.authMode === 'human_ui';
          const existing = readPcbConstraintsStrict(cwd);
          if (!isHumanCaller && Array.isArray(body.locked_refs) && body.locked_refs.length > 0) {
            const humanLocked = new Set(
              (existing?.locked_refs ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.toUpperCase()),
            );
            const conflict = (body.locked_refs as unknown[]).find(
              (r) => typeof r === 'string' && humanLocked.has(r.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_lock_protected',
                error: `权限拦截：器件 ${String(conflict)} 由人工锁定 (source=human)，Agent 禁止解锁删除`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.net_rules) && body.net_rules.length > 0) {
            const humanNetRules = new Set(
              (existing?.net_rules ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.net.trim().toUpperCase()),
            );
            const conflict = (body.net_rules as unknown[]).find(
              (n) => typeof n === 'string' && humanNetRules.has(n.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_net_rule_protected',
                error: `权限拦截：网络规则 ${String(conflict)} 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.assembly_clearances) && body.assembly_clearances.length > 0) {
            const humanAsm = new Set(
              (existing?.assembly_clearances ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.assembly_clearances as unknown[]).find(
              (r) => typeof r === 'string' && humanAsm.has(r.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：器件 ${String(conflict)} 的装配留空由人工设定 (source=human)，Agent 禁止删除`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.protected_exits) && body.protected_exits.length > 0) {
            const humanExits = new Set(
              (existing?.protected_exits ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}::${x.net.trim().toUpperCase()}`),
            );
            const conflict = (body.protected_exits as Array<{ ref?: string; pin?: string; net?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                typeof item?.net === 'string' &&
                humanExits.has(`${item.ref.trim().toUpperCase()}::${item.pin}::${item.net.trim().toUpperCase()}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：受保护出口 ${conflict.ref}.${conflict.pin} (${conflict.net}) 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.priority_targets) && body.priority_targets.length > 0) {
            const humanPrio = new Set(
              (existing?.priority_targets ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => x.ref.trim().toUpperCase()),
            );
            const conflict = (body.priority_targets as unknown[]).find(
              (r) => typeof r === 'string' && humanPrio.has(r.trim().toUpperCase()),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：优先近脚约束 ${String(conflict)} 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return true;
            }
          }
          if (!isHumanCaller && Array.isArray(body.pin_name_overrides) && body.pin_name_overrides.length > 0) {
            const humanPins = new Set(
              (existing?.pin_name_overrides ?? [])
                .filter((x) => x.source === 'human')
                .map((x) => `${x.ref.trim().toUpperCase()}::${x.pin}`),
            );
            const conflict = (body.pin_name_overrides as Array<{ ref?: string; pin?: string }>).find(
              (item) =>
                typeof item?.ref === 'string' &&
                typeof item?.pin === 'string' &&
                humanPins.has(`${item.ref.trim().toUpperCase()}::${item.pin}`),
            );
            if (conflict) {
              sendJson(403, {
                ok: false,
                code: 'human_constraint_protected',
                error: `权限拦截：脚名覆写 ${conflict.ref}.${conflict.pin} 由人工设定 (source=human)，Agent 禁止删除`,
              });
              return true;
            }
          }
          const removal: PcbConstraintsRemoval = {
            ...(body.default_via === true ? { default_via: true } : {}),
            ...(Array.isArray(body.locked_refs) ? { locked_refs: body.locked_refs } : {}),
            ...(Array.isArray(body.assembly_clearances) ? { assembly_clearances: body.assembly_clearances } : {}),
            ...(Array.isArray(body.protected_exits) ? { protected_exits: body.protected_exits } : {}),
            ...(Array.isArray(body.priority_targets) ? { priority_targets: body.priority_targets } : {}),
            ...(Array.isArray(body.pin_name_overrides) ? { pin_name_overrides: body.pin_name_overrides } : {}),
            ...(Array.isArray(body.net_rules) ? { net_rules: body.net_rules } : {}),
          };
          const saved = removePcbConstraints(cwd, removal);
          sendJson(200, { ok: true, cwd, path: saved.path, constraints: saved.constraints });
          return true;
        }
        sendJson(400, { ok: false, error: `不支持的约束操作：${action}` });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
  return false;
}
