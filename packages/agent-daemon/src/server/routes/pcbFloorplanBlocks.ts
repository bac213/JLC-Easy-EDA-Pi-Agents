// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { resolveTrustedPcbCwd } from '../pcbRouteHelpers.js';
import type { PcbBrief } from '@eda-pi/protocol';
import { applyPcbBoardOutline, capturePcbSceneReadOnly, invalidateTicketsForBoard, listPcbGuiSessions, resolvePcbGuiSession } from '../../pcb/layoutService.js';
import type { BoardOutlineShape } from '../../pcb/boardGeometry.js';
import { readPcbBrief, readPcbConstraints } from '../../pcb/briefStore.js';
import { buildMacroFloorplanDraft, cacheLatestMacroDraft, computeTopologyMatrix, getCachedLatestMacroDraft, invalidateCachedMacroDraft, loadSchematicLayoutHints, previewFloorplanPlacement, readOnlyPlacementsToMacroHints, readPcbFloorplan, savePcbFloorplan, saveSchematicLayoutHints } from '../../pcb/floorplanService.js';
import type { BlockMacroPackOptions } from '../../pcb/blockMacroPacker.js';
import type { CardinalSide, ModuleBlock } from '../../pcb/moduleBlock.js';
import { buildModuleDigestFromReview, listPcbModuleDigests, savePcbModuleDigest } from '../../pcb/localStageService.js';
import { normalizeBoardPartitionKey, resolveAndVerifyBoardRevisionInput, validateSceneMatchesIdentity } from '../../scheduler/pcbGateScheduler.js';
import { CanvasLockBusyError, collectSchematicPlacementsReadOnly } from '../../tools/edaInspectService.js';

export async function handlePcbFloorplanBlocksRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { options, withCanvasLock, pcbGateRegistry, bridge, resolveWorkspaceForProject, pcbLayout, blockFirst, chatProposals } = serverCtx;
  const { req, urlPath, readJsonBody, resolvePcbBoardIdentity, isClientDisconnected, sendJson, enforceAgentRbac } = reqCtx;

    if (urlPath === '/api/eda/pcb/export-module-digest' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const initialTicket = typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : '';
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket: initialTicket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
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
        let ticket = typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : '';
        if (!ticket) {
          const requested =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          const { picked } = await resolvePcbGuiSession(bridge, {
            preferredSession: requested,
            workspaceDir: cwd,
          });
          if (!picked) {
            sendJson(400, { ok: false, error: '缺少 ticket 且无法唯一确定活动 PCB 窗口' });
            return true;
          }
          const preview = (await pcbLayout({
            action: 'preview',
            session: picked.id,
            compare: true,
            discover: true,
          })) as { ticket?: string | null };
          if (!preview.ticket) {
            sendJson(400, { ok: false, error: '当前选区未能生成有效局部快照' });
            return true;
          }
          ticket = preview.ticket;
        }
        const ctx = pcbLayout.getTicketContext(ticket);
        if (!ctx) {
          sendJson(400, { ok: false, error: '预览票据已过期，请先调用 eda_pcb_inspect_selection' });
          return true;
        }
        const brief = ctx.brief ?? readPcbBrief(cwd);
        const constraints = ctx.constraints ?? readPcbConstraints(cwd);
        const moduleId =
          (typeof body.module_id === 'string' && body.module_id.trim()) ||
          brief?.modules.find((m) =>
            m.anchor_refs.some((r) => r.toUpperCase() === ctx.review.anchor.ref.toUpperCase()),
          )?.id ||
          `mod_${ctx.review.anchor.ref.toLowerCase()}`;
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            ticket,
            extraModuleId: moduleId,
            checkModuleScope: true,
          }).ok
        ) {
          return true;
        }
        let copper = null;
        if (body.include_copper === true) {
          try {
            copper = (await pcbLayout({ action: 'copper', ticket, choice: 'best' })) as Parameters<
              typeof buildModuleDigestFromReview
            >[0]['copper'];
          } catch {
            /* best-effort copper check */
          }
        }
        const extraNotes = Array.isArray(body.human_notes)
          ? body.human_notes.filter((x): x is string => typeof x === 'string')
          : [];
        const digest = buildModuleDigestFromReview({
          moduleId,
          anchorLayer: ctx.anchorLayer,
          review: ctx.review,
          brief,
          constraints,
          copper,
          extraNotes,
        });
        const saved = savePcbModuleDigest(cwd, digest);
        sendJson(200, {
          ok: true,
          module_id: saved.digest.module_id,
          anchor_ref: saved.digest.anchor_ref,
          yaml_path: saved.yamlPath,
          relative_path: saved.relativePath,
          occupied_bbox_mm: saved.digest.occupied_bbox_mm,
          exit_port_count: saved.digest.exit_ports.length,
          local_copper_status: saved.digest.local_copper_status,
          total_digests_in_project: listPcbModuleDigests(cwd).length,
          yaml_preview: saved.yamlText,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/proposals' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const session = reqUrl.searchParams.get('session')?.trim() || undefined;
        const proposals = chatProposals.list(session).map((p) => ({
          id: p.id,
          session: p.session,
          ticket: p.ticket,
          anchorRef: p.anchorRef,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
          kind: p.kind,
          summary: p.summary,
          reason: p.reason,
          edit: p.edit,
          edits: p.edits ?? (p.edit ? [p.edit] : []),
          stepCount: (p.edits ?? (p.edit ? [p.edit] : [])).length,
          sourceSessionId: p.sourceSessionId,
          pendingCollisionsCount: p.pendingCollisionsCount ?? 0,
          readyToAdopt: p.readyToAdopt !== false && (p.pendingCollisionsCount ?? 0) === 0,
          copperSummary: p.copperSummary,
          metricsDiff: p.metricsDiff,
          warning: p.warning,
          degradations: p.degradations,
          hasPreviewImage: Boolean(p.previewPngBase64),
        }));
        sendJson(200, { ok: true, proposals });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/proposals/dismiss' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const id = typeof body.id === 'string' ? body.id.trim() : '';
        if (!id) {
          sendJson(400, { ok: false, error: '缺少提案 id' });
          return true;
        }
        const ok = body.applied === true ? chatProposals.markApplied(id) : chatProposals.dismiss(id);
        sendJson(200, { ok, id });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/topology-matrix' && req.method === 'POST') {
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
        if (!brief) {
          sendJson(400, { ok: false, error: '尚未生成 .eda-agent/pcb-brief.yaml，请先运行 S4 交接建档 (audit / pcb_handoff)' });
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
            /* best-effort live PCB read */
          }
        }
        const matrix = computeTopologyMatrix(brief, scene);
        sendJson(200, {
          ok: true,
          project_name: brief.project_name,
          has_existing_floorplan: Boolean(readPcbFloorplan(cwd)),
          ...matrix,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/floorplan/preview' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return true;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        const brief = cwd ? readPcbBrief(cwd) : null;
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
            /* offline floorplan preview is fine without live PCB */
          }
        }
        let payload =
          typeof body.floorplan_yaml === 'string'
            ? (await import('yaml')).parse(body.floorplan_yaml)
            : body.floorplan;
        if (!payload && body.use_latest_draft === true) {
          const cached = cwd
            ? getCachedLatestMacroDraft(cwd, {
                projectUuid: scene?.target?.project,
                pcbUuid: scene?.target?.pcb,
              })
            : null;
          if (!cached?.suggestedFloorplan) {
            sendJson(400, {
              ok: false,
              error: '当前板卡暂无有效可复用的宏观草案缓存（或板框已变更），请先调用 eda_pcb_floorplan_draft 或显式传入 floorplan 对象',
            });
            return true;
          }
          payload = {
            ...cached.suggestedFloorplan,
            ...(typeof body.notes === 'string' && body.notes.trim() ? { notes: body.notes.trim() } : {}),
          };
        }
        const preview = previewFloorplanPlacement(payload, brief, scene);
        sendJson(200, { ok: true, ...preview });
      } catch (e) {
        const zodIssues =
          e && typeof e === 'object' && Array.isArray((e as { issues?: unknown[] }).issues)
            ? ((e as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues)
            : null;
        if (zodIssues) {
          const lines = zodIssues.slice(0, 12).map((iss) => {
            const p = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '(root)';
            return `${p}: ${iss.message ?? 'invalid'}`;
          });
          sendJson(400, {
            ok: false,
            error: `PcbFloorplanSchema 校验失败（共 ${zodIssues.length} 项）：${lines.join('；')}`,
            expected_schema:
              "顶层字段：{ schema_version:'pcb-floorplan/v1', board_outline_mm?:{width,height,min_x?,min_y?,max_x?,max_y?}, power_tree:[{rail,from_ref,to_refs[],max_current_ma?,note?}], zones:[{module_id,label,x_mm,y_mm,width_mm,height_mm,layer?:'top'|'bottom'|'both',keepout_note?}], anchors:[{ref,module_id,x_mm,y_mm,rotation_deg?,layer?:'top'|'bottom',fixed?,rationale?}], inter_module_flows:[{from_module,to_module,nets[],signal_class?,preferred_corridor?,note?}], notes? }。推荐直接传结构化 JSON 对象参数 `floorplan`。",
          });
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          sendJson(400, {
            ok: false,
            error: `${msg}（提示：若为 YAML 缩进/语法错误，推荐改传结构化 JSON 对象参数 \`floorplan\`）`,
          });
        }
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/floorplan/save' && req.method === 'POST') {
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
        let liveScene = null;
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
            liveScene = snap.scene;
          } catch {
            /* offline save allowed when EDA is not connected */
          }
        }
        let payload =
          typeof body.floorplan_yaml === 'string'
            ? (await import('yaml')).parse(body.floorplan_yaml)
            : body.floorplan;
        if (!payload && body.use_latest_draft === true) {
          const cached = cwd
            ? getCachedLatestMacroDraft(cwd, {
                projectUuid: liveScene?.target?.project,
                pcbUuid: liveScene?.target?.pcb,
              })
            : null;
          if (!cached?.suggestedFloorplan) {
            sendJson(400, {
              ok: false,
              error: '当前板卡暂无有效可复用的宏观草案缓存（或板框已变更），请先调用 eda_pcb_floorplan_draft 或显式传入 floorplan 对象',
            });
            return true;
          }
          payload = {
            ...cached.suggestedFloorplan,
            ...(typeof body.notes === 'string' && body.notes.trim() ? { notes: body.notes.trim() } : {}),
          };
        }
        const brief = readPcbBrief(cwd);
        const check = previewFloorplanPlacement(payload, brief, liveScene);
        if (!check.valid && body.force !== true) {
          sendJson(400, {
            ok: false,
            error: '整板规划存在阻断性几何冲突（分区超板框/重叠或主件过近），未落盘',
            issues: check.issues,
          });
          return true;
        }
        const saved = savePcbFloorplan(cwd, payload);
        sendJson(200, {
          ok: true,
          yaml_path: saved.yamlPath,
          md_path: saved.mdPath,
          zone_count: saved.floorplan.zones.length,
          anchor_count: saved.floorplan.anchors.length,
          power_tree_count: saved.floorplan.power_tree.length,
          proposed_macro_crossings: check.proposed_macro_crossings,
          warnings: check.issues.filter((i) => i.severity === 'warn'),
        });
      } catch (e) {
        const zodIssues =
          e && typeof e === 'object' && Array.isArray((e as { issues?: unknown[] }).issues)
            ? ((e as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues)
            : null;
        if (zodIssues) {
          const lines = zodIssues.slice(0, 12).map((iss) => {
            const p = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '(root)';
            return `${p}: ${iss.message ?? 'invalid'}`;
          });
          sendJson(400, {
            ok: false,
            error: `PcbFloorplanSchema 校验失败（共 ${zodIssues.length} 项）：${lines.join('；')}`,
            expected_schema:
              "顶层字段：{ schema_version:'pcb-floorplan/v1', board_outline_mm?:{width,height,min_x?,min_y?,max_x?,max_y?}, power_tree:[{rail,from_ref,to_refs[],max_current_ma?,note?}], zones:[{module_id,label,x_mm,y_mm,width_mm,height_mm,layer?:'top'|'bottom'|'both',keepout_note?}], anchors:[{ref,module_id,x_mm,y_mm,rotation_deg?,layer?:'top'|'bottom',fixed?,rationale?}], inter_module_flows:[{from_module,to_module,nets[],signal_class?,preferred_corridor?,note?}], notes? }。推荐直接传结构化 JSON 对象参数 `floorplan`。",
          });
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          sendJson(400, {
            ok: false,
            error: `${msg}（提示：若为 YAML 缩进/语法错误，推荐改传结构化 JSON 对象参数 \`floorplan\`）`,
          });
        }
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/board-outline' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return true;
        }
        const shapeRaw =
          body.shape === undefined || body.shape === null || body.shape === ''
            ? 'rounded_rect'
            : typeof body.shape === 'string'
              ? body.shape.trim().toLowerCase()
              : '__invalid__';
        if (shapeRaw !== 'rect' && shapeRaw !== 'rounded_rect' && shapeRaw !== 'chamfered_rect') {
          sendJson(400, {
            ok: false,
            error: `不支持的板框形态 shape="${String(body.shape)}"；仅支持 rect / rounded_rect / chamfered_rect（异形板框请由用户在嘉立创 EDA 中自行绘制/导入）`,
          });
          return true;
        }
        const shape: BoardOutlineShape = shapeRaw;
        const widthMm = Number(body.width_mm ?? body.widthMm);
        const heightMm = Number(body.height_mm ?? body.heightMm);
        if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm) || widthMm < 10 || heightMm < 10 || widthMm > 600 || heightMm > 600) {
          sendJson(400, { ok: false, error: '请提供合法板框尺寸 width_mm / height_mm（范围 10~600 mm）' });
          return true;
        }
        const cornerRaw = body.corner_mm ?? body.cornerMm ?? body.corner_radius_mm ?? body.chamfer_mm;
        const cornerMm = cornerRaw !== undefined ? Number(cornerRaw) : undefined;
        if (cornerMm !== undefined && (!Number.isFinite(cornerMm) || cornerMm < 0)) {
          sendJson(400, { ok: false, error: 'corner_mm 必须为非负有限数值' });
          return true;
        }
        const originXRaw = body.origin_x_mm ?? body.originXMm;
        const originYRaw = body.origin_y_mm ?? body.originYMm;
        const lineWidthRaw = body.line_width_mm ?? body.lineWidthMm;
        const requestedSession =
          typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        const replaceExisting = body.replace_existing === true || body.replaceExisting === true;
        const result = await applyPcbBoardOutline(
          options.pcbCliOverride ?? bridge,
          (fn) =>
            withCanvasLock(fn, {
              operation: 'set_board_outline',
              acquireTimeoutMs: 15_000,
              isCancelled: isClientDisconnected,
            }),
          {
            shape,
            widthMm,
            heightMm,
            ...(originXRaw !== undefined && Number.isFinite(Number(originXRaw)) ? { originXMm: Number(originXRaw) } : {}),
            ...(originYRaw !== undefined && Number.isFinite(Number(originYRaw)) ? { originYMm: Number(originYRaw) } : {}),
            ...(cornerMm !== undefined && Number.isFinite(cornerMm) ? { cornerMm } : {}),
            ...(lineWidthRaw !== undefined && Number.isFinite(Number(lineWidthRaw)) ? { lineWidthMm: Number(lineWidthRaw) } : {}),
            replaceExisting,
            preferredSession: requestedSession,
            workspaceDir:
              (typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : resolveWorkspaceForProject()) ??
              options.workspaceDir,
          },
        );
        if (result.ok === false) {
          sendJson(409, result);
          return true;
        }
        // Invalidate cached Macro drafts & (on replacement) stale tickets/verified workOrders for this board!
        const outlineCwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject();
        const resultTarget =
          result.target && typeof result.target === 'object'
            ? (result.target as { project?: string; pcb?: string })
            : undefined;
        const targetPcbUuid = typeof resultTarget?.pcb === 'string' ? resultTarget.pcb : undefined;
        const targetProjUuid = typeof resultTarget?.project === 'string' ? resultTarget.project : undefined;
        if (outlineCwd) {
          invalidateCachedMacroDraft(outlineCwd, targetPcbUuid);
        }
        if (replaceExisting && targetPcbUuid) {
          invalidateTicketsForBoard(targetPcbUuid);
          if (outlineCwd) {
            const existingGate = pcbGateRegistry.get({
              workspacePath: outlineCwd,
              projectUuid: targetProjUuid,
              pcbUuid: targetPcbUuid,
            });
            if (existingGate && result.stamp) {
              const nextRev = `outline-${String(result.stamp).slice(0, 12)}`;
              existingGate.setBoardRevision(nextRev, { invalidateOnChange: true });
            }
          }
        }
        sendJson(200, result);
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
        const msg = e instanceof Error ? e.message : String(e);
        if (/time[ -]?out|timed out|超时/i.test(msg)) {
          sendJson(504, {
            ok: false,
            code: 'WRITE_UNCONFIRMED',
            commit_state: 'UNCONFIRMED',
            error: `${msg}（板框写入可能已落盘；重调同尺寸参数将触发几何幂等返回 COMMITTED，或先调 cli.board_outline_read 回读）`,
          });
          return true;
        }
        sendJson(400, { ok: false, error: msg });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/blocks/build' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const planning = body.action === 'plan' || body.action === 'draft' || body.action === 'rollback';
        const rbac = enforceAgentRbac({
          allowedRoles: planning ? ['pcb_floorplan', 'general'] : ['pcb_floorplan', 'pcb_layout', 'general'],
          body,
          checkModuleScope: body.action !== 'list' && !(body.action === 'delete' && body.clear_all === true),
        });
        if (!rbac.ok) {
          return true;
        }
        const callerRole = rbac.resolved.identity?.role;
        const boundModuleId = rbac.resolved.identity?.moduleId?.trim() || undefined;
        if (callerRole === 'pcb_layout' && body.pinned_world_pos_mm !== undefined && body.pinned_world_pos_mm !== null) {
          sendJson(403, {
            ok: false,
            code: 'role_forbidden_field',
            error: '权限拦截：pcb_layout 仅限局部沙箱收敛，禁止设置整板 pinned_world_pos_mm 绝对坐标',
          });
          return true;
        }
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        if (body.action === 'plan' || body.action === 'draft' || body.action === 'rollback') {
          sendJson(200, await blockFirst.physicalPlanAction({
            workspaceDir: cwd, action: body.action, plan_revision: body.plan_revision, candidate_id: body.candidate_id,
            session: typeof body.session === 'string' ? body.session : undefined,
          }));
          return true;
        }
        if (body.action === 'list') {
          sendJson(200, { ok: true, ...blockFirst.blockPlanStatus(cwd) });
          return true;
        }
        if (body.action === 'delete') {
          if (callerRole === 'pcb_layout' && body.clear_all === true) {
            sendJson(403, {
              ok: false,
              code: 'role_forbidden_action',
              error: '权限拦截：pcb_layout 禁止 clear_all 清空全工程拼块缓存，仅可删除自身绑定模块',
            });
            return true;
          }
          const del = blockFirst.deleteBlocks({
            plan_revision: body.plan_revision,
            workspaceDir: cwd,
            block_id:
              typeof body.block_id === 'string'
                ? body.block_id
                : typeof body.blockId === 'string'
                  ? body.blockId
                  : undefined,
            block_ids: Array.isArray(body.block_ids) ? (body.block_ids as string[]) : undefined,
            clear_all: body.clear_all === true,
            allowedModuleId: callerRole === 'pcb_layout' ? boundModuleId : undefined,
          });
          sendJson(200, del);
          return true;
        }
        const blockId =
          typeof body.block_id === 'string' && body.block_id.trim()
            ? body.block_id.trim()
            : typeof body.blockId === 'string' && body.blockId.trim()
              ? body.blockId.trim()
              : callerRole === 'pcb_layout' && boundModuleId
                ? boundModuleId
                : '';
        if (!blockId) {
          sendJson(400, { ok: false, error: '缺少 block_id 参数（或传 action="list" 查询已有拼块）' });
          return true;
        }
        const hasEdgePref = Object.prototype.hasOwnProperty.call(body, 'edge_preference');
        const edgeRaw = typeof body.edge_preference === 'string' ? body.edge_preference.trim().toUpperCase() : '';
        const edgePref: CardinalSide | null | undefined = !hasEdgePref
          ? undefined
          : edgeRaw === 'N' || edgeRaw === 'S' || edgeRaw === 'E' || edgeRaw === 'W'
            ? (edgeRaw as CardinalSide)
            : null;
        let pinnedWorldPosMm: ModuleBlock['pinnedWorldPosMm'] = undefined;
        if (body.pinned_world_pos_mm !== undefined && body.pinned_world_pos_mm !== null) {
          if (typeof body.pinned_world_pos_mm !== 'object' || Array.isArray(body.pinned_world_pos_mm)) {
            sendJson(400, { ok: false, error: 'pinned_world_pos_mm 必须为对象 { xMm, yMm, rotationDeg? }' });
            return true;
          }
          const po = body.pinned_world_pos_mm as Record<string, unknown>;
          const xMm = Number(po.xMm ?? po.x_mm);
          const yMm = Number(po.yMm ?? po.y_mm);
          const rotRaw = po.rotationDeg ?? po.rotation_deg;
          if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) {
            sendJson(400, { ok: false, error: 'pinned_world_pos_mm 缺少有限数值 xMm / yMm' });
            return true;
          }
          let rotDeg: 0 | 90 | 180 | 270 | undefined;
          if (rotRaw !== undefined) {
            const rn = Number(rotRaw);
            if (rn !== 0 && rn !== 90 && rn !== 180 && rn !== 270) {
              sendJson(400, { ok: false, error: 'pinned_world_pos_mm.rotationDeg 仅支持 0 / 90 / 180 / 270' });
              return true;
            }
            rotDeg = rn;
          }
          pinnedWorldPosMm = { xMm, yMm, ...(rotDeg !== undefined ? { rotationDeg: rotDeg } : {}) };
        }
        const nudges = Array.isArray(body.nudges)
          ? (body.nudges as Array<Record<string, unknown>>)
              .filter((n) => n && typeof n === 'object' && typeof n.ref === 'string' && n.ref.trim())
              .map((n) => ({
                ref: String(n.ref).trim(),
                ...(typeof (n.dxMm ?? n.dx_mm) === 'number' && Number.isFinite(Number(n.dxMm ?? n.dx_mm))
                  ? { dxMm: Number(n.dxMm ?? n.dx_mm) }
                  : {}),
                ...(typeof (n.dyMm ?? n.dy_mm) === 'number' && Number.isFinite(Number(n.dyMm ?? n.dy_mm))
                  ? { dyMm: Number(n.dyMm ?? n.dy_mm) }
                  : {}),
                ...(typeof (n.xMm ?? n.x_mm) === 'number' && Number.isFinite(Number(n.xMm ?? n.x_mm))
                  ? { xMm: Number(n.xMm ?? n.x_mm) }
                  : {}),
                ...(typeof (n.yMm ?? n.y_mm) === 'number' && Number.isFinite(Number(n.yMm ?? n.y_mm))
                  ? { yMm: Number(n.yMm ?? n.y_mm) }
                  : {}),
                ...(typeof (n.rotateDeg ?? n.rotate_deg) === 'number' &&
                Number.isFinite(Number(n.rotateDeg ?? n.rotate_deg))
                  ? { rotateDeg: Number(n.rotateDeg ?? n.rotate_deg) }
                  : {}),
                ...(typeof (n.rotationDeg ?? n.rotation_deg) === 'number' &&
                Number.isFinite(Number(n.rotationDeg ?? n.rotation_deg))
                  ? { rotationDeg: Number(n.rotationDeg ?? n.rotation_deg) }
                  : {}),
                ...(n.layer === 1 || n.layer === 2 ? { layer: n.layer as 1 | 2 } : {}),
              }))
          : undefined;
        const result = await blockFirst.buildBlock({
          plan_revision: body.plan_revision,
          block_id: blockId,
          refs: Array.isArray(body.refs) ? (body.refs as string[]) : undefined,
          strategy: typeof body.strategy === 'string' ? body.strategy : undefined,
          script: typeof body.script === 'string' ? body.script : undefined,
          nudges: nudges?.length ? nudges : undefined,
          select_variant: typeof body.select_variant === 'string' ? body.select_variant.trim() : undefined,
          auto_polish: typeof body.auto_polish === 'boolean' ? body.auto_polish : undefined,
          allow_bottom_flip: typeof body.allow_bottom_flip === 'boolean' ? body.allow_bottom_flip : undefined,
          default_layer: body.default_layer === 1 || body.default_layer === 2 ? (body.default_layer as 1 | 2) : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          anchor_ref: typeof body.anchor_ref === 'string' ? body.anchor_ref : undefined,
          edge_preference: edgePref,
          domain: typeof body.domain === 'string' ? (body.domain as ModuleBlock['domain']) : undefined,
          heat_weight: typeof body.heat_weight === 'number' && Number.isFinite(body.heat_weight) ? body.heat_weight : undefined,
          pinned_world_pos_mm: pinnedWorldPosMm,
          neighbor_block_ids: Array.isArray(body.neighbor_block_ids)
            ? (body.neighbor_block_ids as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : undefined,
          ...(body.render_layer !== undefined ? { render_layer: body.render_layer as number | string } : {}),
          params:
            body.params && typeof body.params === 'object' && !Array.isArray(body.params)
              ? (body.params as Record<string, unknown>)
              : undefined,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        sendJson(200, result);
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/blocks/pack' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const wantsApply = body.apply === true;
        const rbac = enforceAgentRbac({
          allowedRoles: wantsApply ? ['general'] : body.accept_plan === true || body.trial_interfaces === true || body.joint_escape !== undefined || body.joint_escape_id !== undefined || body.routing_control !== undefined
            ? ['pcb_floorplan', 'general'] : ['pcb_floorplan', 'pcb_review', 'general'],
          body,
        });
        if (!rbac.ok) {
          return true;
        }
        const cwd = resolveTrustedPcbCwd(serverCtx, body, rbac.resolved);
        let virtualBoardMm: BlockMacroPackOptions['virtualBoardMm'];
        if (body.virtual_board_mm !== undefined && body.virtual_board_mm !== null) {
          if (typeof body.virtual_board_mm !== 'object' || Array.isArray(body.virtual_board_mm)) {
            sendJson(400, { ok: false, error: 'virtual_board_mm 必须为对象 { width, height, originX?, originY? }' });
            return true;
          }
          const vb = body.virtual_board_mm as Record<string, unknown>;
          const width = Number(vb.width);
          const height = Number(vb.height);
          if (!Number.isFinite(width) || !Number.isFinite(height) || width < 10 || height < 10) {
            sendJson(400, { ok: false, error: 'virtual_board_mm width/height 必须为 >= 10 mm 的有限数' });
            return true;
          }
          const ox = vb.originX !== undefined ? Number(vb.originX) : undefined;
          const oy = vb.originY !== undefined ? Number(vb.originY) : undefined;
          virtualBoardMm = {
            width,
            height,
            ...(ox !== undefined && Number.isFinite(ox) ? { originX: ox } : {}),
            ...(oy !== undefined && Number.isFinite(oy) ? { originY: oy } : {}),
          };
        }
        let seedOriginsMm: BlockMacroPackOptions['seedOriginsMm'];
        if (body.seed_origins_mm !== undefined && body.seed_origins_mm !== null) {
          if (typeof body.seed_origins_mm !== 'object' || Array.isArray(body.seed_origins_mm)) {
            sendJson(400, { ok: false, error: 'seed_origins_mm 必须为 { [blockId]: { xMm, yMm } } 映射' });
            return true;
          }
          seedOriginsMm = {};
          for (const [bk, val] of Object.entries(body.seed_origins_mm as Record<string, unknown>)) {
            if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
            const rec = val as Record<string, unknown>;
            const xMm = Number(rec.xMm ?? rec.x_mm);
            const yMm = Number(rec.yMm ?? rec.y_mm);
            if (Number.isFinite(xMm) && Number.isFinite(yMm)) {
              seedOriginsMm[bk] = { xMm, yMm };
            }
          }
        }
        let seedRotationsDeg: BlockMacroPackOptions['seedRotationsDeg'];
        if (body.seed_rotations_deg !== undefined && body.seed_rotations_deg !== null) {
          if (typeof body.seed_rotations_deg !== 'object' || Array.isArray(body.seed_rotations_deg)) {
            sendJson(400, { ok: false, error: 'seed_rotations_deg 必须为 { [blockId]: 0|90|180|270 } 映射' });
            return true;
          }
          seedRotationsDeg = {};
          for (const [bk, val] of Object.entries(body.seed_rotations_deg as Record<string, unknown>)) {
            const deg = ((Math.round(Number(val) / 90) * 90) % 360 + 360) % 360;
            if (deg === 0 || deg === 90 || deg === 180 || deg === 270) {
              seedRotationsDeg[bk] = deg;
            }
          }
        }
        const opts: BlockMacroPackOptions = {
          ...(typeof body.inter_block_gap_mm === 'number' && Number.isFinite(body.inter_block_gap_mm)
            ? { interBlockGapMm: body.inter_block_gap_mm }
            : {}),
          ...(typeof body.edge_clearance_mm === 'number' && Number.isFinite(body.edge_clearance_mm)
            ? { edgeClearanceMm: body.edge_clearance_mm }
            : {}),
          ...(typeof body.allow_rotation === 'boolean' ? { allowRotation: body.allow_rotation } : {}),
          ...(typeof body.allow_variant_switch === 'boolean' ? { allowVariantSwitch: body.allow_variant_switch } : {}),
          ...(typeof body.legalize_only === 'boolean' ? { legalizeOnly: body.legalize_only } : {}),
          ...(typeof body.auto_nudge === 'boolean' ? { autoNudge: body.auto_nudge } : {}),
          ...(typeof body.dynamic_streets === 'boolean' ? { dynamicStreets: body.dynamic_streets } : {}),
          ...(typeof body.include_local_copper === 'boolean' ? { includeLocalCopper: body.include_local_copper } : {}),
          ...(typeof body.use_macro_prior === 'boolean' ? { useMacroPrior: body.use_macro_prior } : {}),
          ...(body.style === 'auto' || body.style === 'macro_prior' || body.style === 'compact_flow'
            ? { style: body.style }
            : {}),
          ...(virtualBoardMm ? { virtualBoardMm } : {}),
          ...(seedOriginsMm ? { seedOriginsMm } : {}),
          ...(seedRotationsDeg ? { seedRotationsDeg } : {}),
          ...(Array.isArray(body.pinned_block_ids)
            ? {
                pinnedBlockIds: (body.pinned_block_ids as unknown[])
                  .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                  .map((x) => x.trim()),
              }
            : {}),
          ...(typeof body.steps === 'number' && Number.isFinite(body.steps) ? { steps: body.steps } : {}),
        };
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
        const blockSidesRaw =
          body.block_sides && typeof body.block_sides === 'object' && !Array.isArray(body.block_sides)
            ? (body.block_sides as Record<string, unknown>)
            : undefined;
        const blockSides: Record<string, 1 | 2> = {};
        if (blockSidesRaw) {
          for (const [k, v] of Object.entries(blockSidesRaw)) {
            const bid = k.trim();
            if (!bid) continue;
            if (v === 2 || v === '2' || (typeof v === 'string' && v.trim().toLowerCase() === 'bottom')) {
              blockSides[bid] = 2;
            } else if (v === 1 || v === '1' || (typeof v === 'string' && v.trim().toLowerCase() === 'top')) {
              blockSides[bid] = 1;
            }
          }
        }
        const result = await blockFirst.packBlocks({
          plan_revision: body.plan_revision, accept_plan: body.accept_plan === true,
          trial_interfaces: body.trial_interfaces === true,
          joint_escape: body.joint_escape, joint_escape_id: body.joint_escape_id,
          routing_control:body.routing_control,
          required_connections: body.required_connections,
          block_ids: Array.isArray(body.block_ids) ? (body.block_ids as string[]) : undefined,
          ...(Object.keys(blockSides).length > 0 ? { block_sides: blockSides } : {}),
          options: opts,
          ...(zoomRegionMm ? { zoom_region_mm: zoomRegionMm } : {}),
          ...(typeof body.include_local_copper_visual === 'boolean'
            ? { include_local_copper_visual: body.include_local_copper_visual }
            : {}),
          ...(body.render_layer !== undefined ? { render_layer: body.render_layer as number | string } : {}),
          apply: wantsApply,
          workspaceDir: cwd,
          session: typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined,
        });
        sendJson(200, {
          ok: result.ok,
          applied: result.applied ?? false,
          ...(result.staged_id ? { staged_id: result.staged_id } : {}),
          ...(result.checkpoint_id ? { checkpoint_id: result.checkpoint_id } : {}),
          diagnostics: result.diagnostics,
          pack_connectivity: result.pack_connectivity,
          ...(result.physical_plan ? { physical_plan: result.physical_plan } : {}),
          ...(result.routing_global ? { routing_global: result.routing_global } : {}),
          metrics: result.packed.metrics,
          ...(result.packed.macroPrior ? { macro_prior: result.packed.macroPrior } : {}),
          ...(body.include_ascii === true ? { ascii_map: result.packed.asciiMap, legend: result.packed.legend } : {}),
          ...(result.preview_png_base64 ? { preview_png_base64: result.preview_png_base64 } : {}),
          ...(result.visual_legend ? { visual_legend: result.visual_legend } : {}),
          warnings: result.packed.warnings,
          patch_summary: result.patch_summary,
          validation_ok: result.validation_ok,
          validation_errors: result.validation_errors,
          placed_blocks: result.packed.placedBlocks.map((pb) => ({
            block_id: pb.blockId,
            variant_id: pb.variantId,
            origin_mm: [pb.originXMm, pb.originYMm],
            rotation_deg: pb.rotationDeg,
            pinned: pb.pinned,
            fill_ratio: pb.fillRatio,
            aabb_mm: pb.aabb,
            collision_rect_count: pb.collisionRects.length,
            part_count: pb.partsWorld.length,
          })),
          ...(result.canvas_result ? { canvas_result: result.canvas_result } : {}),
          ...(body.include_patch === true ? { patch: result.patch } : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/floorplan/draft' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['pcb_floorplan', 'general'], body }).ok) {
          return true;
        }
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        const brief: PcbBrief | null =
          body.brief && typeof body.brief === 'object' && !Array.isArray(body.brief)
            ? (body.brief as PcbBrief)
            : cwd
              ? readPcbBrief(cwd)
              : null;
        let scene: Parameters<typeof buildMacroFloorplanDraft>[0] | null =
          body.scene && typeof body.scene === 'object' && !Array.isArray(body.scene)
            ? (body.scene as Parameters<typeof buildMacroFloorplanDraft>[0])
            : null;
        const idObj =
          body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
            ? (body.identity as Record<string, unknown>)
            : undefined;
        const gateIdObj =
          body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
            ? (body.gateIdentity as Record<string, unknown>)
            : undefined;
        const revCheck = resolveAndVerifyBoardRevisionInput({
          top: body.boardRevision,
          identity: idObj?.boardRevision,
          gateIdentity: gateIdObj?.boardRevision,
        });
        if (!revCheck.ok) {
          sendJson(409, { ok: false, code: revCheck.code, error: revCheck.error });
          return true;
        }
        const hasExplicitIdentity = Boolean(
          idObj ||
            gateIdObj ||
            (typeof body.projectUuid === 'string' && body.projectUuid.trim()) ||
            (typeof body.pcbUuid === 'string' && body.pcbUuid.trim()),
        );
        if (!scene) {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          const snap = await capturePcbSceneReadOnly(
            options.pcbCliOverride ?? bridge,
            withCanvasLock,
            requestedSession,
            cwd ?? options.workspaceDir,
          );
          scene = snap.scene;
        } else if (hasExplicitIdentity) {
          const explicitIdentity = resolvePcbBoardIdentity(body);
          const sceneCheck = validateSceneMatchesIdentity(scene, explicitIdentity);
          if (!sceneCheck.ok) {
            sendJson(409, {
              ok: false,
              code: sceneCheck.code,
              error: sceneCheck.error,
              partitionKey: normalizeBoardPartitionKey(explicitIdentity),
            });
            return true;
          }
        }
        const usedCallerScene = Boolean(body.scene && typeof body.scene === 'object' && !Array.isArray(body.scene));
        const sceneProjectUuid = scene?.target?.project;
        // Auto-wire `has_sch = 1` schematic layout hints: explicit body -> live probe (when matching PCB) -> project-verified `.eda-agent/sch-layout-hints.json`
        let resolvedSchematicCoords: NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['schematicCoords'];
        if (body.schematicCoords && typeof body.schematicCoords === 'object' && !Array.isArray(body.schematicCoords)) {
          resolvedSchematicCoords = body.schematicCoords as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['schematicCoords'];
        } else {
          const cachedHints = cwd ? loadSchematicLayoutHints(cwd, sceneProjectUuid) : null;
          const sceneRefSet = new Set((scene?.parts ?? []).map((p) => p.ref.trim().toUpperCase()));
          let cacheOverlap = 0;
          if (cachedHints) {
            for (const k of Object.keys(cachedHints)) {
              if (sceneRefSet.has(k.trim().toUpperCase())) cacheOverlap += 1;
            }
          }
          const cacheGood =
            Boolean(cachedHints) && cacheOverlap >= Math.min(4, Math.ceil(sceneRefSet.size * 0.45));
          if (cacheGood) {
            resolvedSchematicCoords = cachedHints!;
          } else {
            try {
              const schPlacements = await collectSchematicPlacementsReadOnly(bridge, { maxPages: 12, timeoutMs: 2500 });
              if (schPlacements.size > 0) {
                let liveOverlap = 0;
                for (const k of schPlacements.keys()) {
                  if (sceneRefSet.has(k.trim().toUpperCase())) liveOverlap += 1;
                }
                if (liveOverlap >= Math.min(3, Math.ceil(sceneRefSet.size * 0.3))) {
                  const converted = readOnlyPlacementsToMacroHints(schPlacements);
                  if (Object.keys(converted).length > 0) {
                    resolvedSchematicCoords = converted;
                    if (cwd) saveSchematicLayoutHints(cwd, converted, sceneProjectUuid);
                  }
                }
              }
            } catch {
              /* schematic hints are strictly optional */
            }
            if (!resolvedSchematicCoords && cachedHints) {
              resolvedSchematicCoords = cachedHints;
            }
          }
        }
        const edgePrefsRaw = body.edgePreferences ?? body.edge_preferences;
        const draftOpts: Parameters<typeof buildMacroFloorplanDraft>[2] = {
          ...(body.moduleMap && typeof body.moduleMap === 'object' && !Array.isArray(body.moduleMap)
            ? { moduleMap: body.moduleMap as Record<string, string> }
            : {}),
          ...(Array.isArray(body.lockedRefs) ? { lockedRefs: body.lockedRefs.map(String) } : {}),
          ...(edgePrefsRaw && typeof edgePrefsRaw === 'object' && !Array.isArray(edgePrefsRaw)
            ? { edgePreferences: edgePrefsRaw as Record<string, string> }
            : {}),
          ...(resolvedSchematicCoords ? { schematicCoords: resolvedSchematicCoords } : {}),
          ...(typeof body.refinerSteps === 'number' ? { refinerSteps: body.refinerSteps } : {}),
          ...(typeof body.densityFactor === 'number' ? { densityFactor: body.densityFactor } : {}),
          ...(typeof body.minModuleGapMm === 'number' ? { minModuleGapMm: body.minModuleGapMm } : {}),
          ...(typeof body.edgeMarginMm === 'number' ? { edgeMarginMm: body.edgeMarginMm } : {}),
          ...(typeof body.legalizeWithRust === 'boolean' ? { legalizeWithRust: body.legalizeWithRust } : {}),
          ...(body.partitionOptions && typeof body.partitionOptions === 'object' && !Array.isArray(body.partitionOptions)
            ? { partitionOptions: body.partitionOptions as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['partitionOptions'] }
            : {}),
          ...(body.reconcileOptions && typeof body.reconcileOptions === 'object' && !Array.isArray(body.reconcileOptions)
            ? { reconcileOptions: body.reconcileOptions as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['reconcileOptions'] }
            : {}),
          ...(body.moduleSpecs && typeof body.moduleSpecs === 'object' && !Array.isArray(body.moduleSpecs)
            ? { moduleSpecs: body.moduleSpecs as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['moduleSpecs'] }
            : {}),
          ...(Array.isArray(body.layoutGuidelines)
            ? { layoutGuidelines: body.layoutGuidelines as NonNullable<Parameters<typeof buildMacroFloorplanDraft>[2]>['layoutGuidelines'] }
            : {}),
        };
        const draft = await buildMacroFloorplanDraft(scene, brief, draftOpts);
        const wantSaveFloorplan = body.save_floorplan === true || body.saveFloorplan === true;
        const wantLock = body.lock === true || body.autoLock === true;
        const identity = resolvePcbBoardIdentity(body, undefined, scene.target);
        let verifiedWorkOrdersHash: string | undefined;
        if (draft.lockable === true && draft.workOrders.length > 0) {
          const rec = pcbGateRegistry.recordVerifiedWorkOrders(identity, draft.workOrders, {
            ...(revCheck.boardRevision ? { boardRevision: revCheck.boardRevision } : {}),
            source: 'floorplan_draft',
          });
          if (!rec.ok) {
            sendJson(409, {
              ok: false,
              code: rec.code,
              error: rec.error ?? '已核验工单登记被 PCB 门禁拒绝',
              locked: false,
              partitionKey: normalizeBoardPartitionKey(identity),
              ...draft,
            });
            return true;
          }
          verifiedWorkOrdersHash = rec.verifiedWorkOrdersHash;
        }
        // Only cache verified/feasible drafts (never poison cache with failed/409/unvalidated caller-scene drafts!)
        const allowCache =
          Boolean(cwd) &&
          draft.feasible &&
          draft.partitionReport.valid &&
          Boolean(draft.suggestedFloorplan) &&
          (!usedCallerScene || hasExplicitIdentity);
        if (allowCache && cwd) {
          cacheLatestMacroDraft(cwd, draft, {
            projectUuid: identity.projectUuid,
            pcbUuid: identity.pcbUuid,
            boardRevision: revCheck.boardRevision,
          });
        }

        let savedFloorplanPaths: { yaml_path: string; md_path: string } | undefined;
        let saveFloorplanError: string | undefined;
        if (wantSaveFloorplan) {
          if (!cwd) {
            saveFloorplanError = '缺少工作区 cwd，无法落盘 .eda-agent/pcb-floorplan.yaml';
          } else if (!draft.suggestedFloorplan || !draft.floorplanQuality?.valid) {
            const blockers = (draft.floorplanQuality?.issues ?? [])
              .filter((i) => i.severity === 'blocker')
              .map((i) => i.summary)
              .slice(0, 4);
            saveFloorplanError = `合成规划方案存在阻断性几何问题，未落盘 pcb-floorplan.yaml：${blockers.join('；') || 'floorplanQuality.valid=false'}`;
          } else {
            try {
              const saved = savePcbFloorplan(cwd, draft.suggestedFloorplan);
              savedFloorplanPaths = { yaml_path: saved.yamlPath, md_path: saved.mdPath };
            } catch (saveErr) {
              saveFloorplanError = saveErr instanceof Error ? saveErr.message : String(saveErr);
            }
          }
        }
        if (wantLock) {
          if (wantSaveFloorplan && !savedFloorplanPaths) {
            sendJson(409, {
              ok: false,
              code: 'floorplan_save_failed',
              error: saveFloorplanError ?? '未能成功落盘 pcb-floorplan.yaml，已中止锁单',
              locked: false,
              ...draft,
            });
            return true;
          }
          if (draft.lockable !== true) {
            sendJson(409, {
              ok: false,
              code: 'draft_not_lockable',
              error: `整板宏规划草案不可锁单 (lockable=false, baselineStatus=${draft.baselineStatus}, feasible=${draft.feasible})`,
              locked: false,
              ...draft,
            });
            return true;
          }
          const lockExec = pcbGateRegistry.executeAction(identity, 'lock_floorplan', {
            workOrders: draft.workOrders,
            ...(revCheck.boardRevision ? { boardRevision: revCheck.boardRevision } : {}),
            ...(idObj ? { identity: idObj } : {}),
            ...(gateIdObj ? { gateIdentity: gateIdObj } : {}),
          });
          if (!lockExec.ok) {
            sendJson(409, {
              ok: false,
              ...(lockExec.actionResult.code ? { code: lockExec.actionResult.code } : {}),
              error: lockExec.actionResult.error ?? '锁单被 PCB 门禁拒绝',
              locked: false,
              partitionKey: lockExec.partitionKey,
              lockResult: lockExec.actionResult,
              snapshot: lockExec.snapshot,
              ...draft,
            });
            return true;
          }
          sendJson(200, {
            ok: true,
            locked: true,
            partitionKey: lockExec.partitionKey,
            ...(verifiedWorkOrdersHash ? { verifiedWorkOrdersHash } : {}),
            ...(savedFloorplanPaths ? { savedFloorplan: savedFloorplanPaths } : {}),
            lockResult: lockExec.actionResult,
            snapshot: lockExec.snapshot,
            ...draft,
          });
          return true;
        }
        sendJson(200, {
          ok: true,
          ...(verifiedWorkOrdersHash
            ? { verifiedWorkOrdersHash, partitionKey: normalizeBoardPartitionKey(identity) }
            : {}),
          ...(savedFloorplanPaths ? { savedFloorplan: savedFloorplanPaths } : {}),
          ...(saveFloorplanError ? { saveFloorplanError } : {}),
          ...draft,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
  return false;
}
