// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { InvalidJsonBodyError } from '../httpHelpers.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readModuleArtifactSummary, readPlanFiles, savePlanFiles, setPlanTaskStatus, submitModuleArtifact, syncModuleBlueprint, type ModuleBlueprintSyncPatch } from '../../tools/workflowService.js';
import {
  applyPinSwapToBlueprints,
  applyPinSwapToLiveSchematic,
  listPinSwapEcoProposals,
  loadPinSwapEcoProposal,
  verifyPinSwapOnPcbScene,
} from '../../pcb/pinSwapEco.js';
import { capturePcbSceneReadOnly } from '../../pcb/layoutService.js';
import { getPartsMemoryService } from '../../tools/partsMemoryService.js';
import { getLessonSkillStore } from '../../tools/lessonSkillStore.js';

export async function handleWorkflowMemoryRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { options } = serverCtx;
  const { req, res, urlPath, readJsonBody, sendJson } = reqCtx;

    if (urlPath === '/api/workflow/plan' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd') || options.workspaceDir;
        const result = await readPlanFiles(cwd);
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/workflow/module' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd') || options.workspaceDir;
        const taskId = reqUrl.searchParams.get('task_id') || '';
        const result = await readModuleArtifactSummary(cwd, taskId);
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/workflow/task-status' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const taskId = typeof body.task_id === 'string' ? body.task_id : '';
        const status = typeof body.status === 'string' ? body.status : '';
        const validStatuses = new Set([
          'pending',
          'selecting',
          'waiting_user',
          'selection_review',
          'selection_locked',
          'scripting',
          'completed',
        ]);
        if (!validStatuses.has(status)) {
          sendJson(400, { ok: false, error: `无效的任务状态: ${status}` });
          return true;
        }
        const result = await setPlanTaskStatus(
          cwd,
          taskId,
          status as Parameters<typeof setPlanTaskStatus>[2],
        );
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/workflow/plan' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const planYaml = typeof body.plan_yaml === 'string' ? body.plan_yaml : '';
        const planMd = typeof body.plan_md === 'string' ? body.plan_md : undefined;
        const result = await savePlanFiles(cwd, { plan_yaml: planYaml, plan_md: planMd });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/workflow/module/sync-blueprint' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rbac = reqCtx.enforceAgentRbac({
          allowedRoles: ['audit', 'orchestrator', 'general'],
          body,
        });
        if (!rbac.ok) return true;
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const taskId = typeof body.task_id === 'string' ? body.task_id.trim() : '';
        // Derive caller role from verified RBAC identity (fail-closed to 'audit' so BOM lock cannot be spoofed!)
        const rawVerifiedRole =
          rbac.resolved.identity?.canonicalStageRole ??
          rbac.resolved.identity?.role ??
          (typeof body.role === 'string' ? body.role.trim().toLowerCase() : 'audit');
        const effectiveRole =
          rawVerifiedRole === 'orchestrator' || rawVerifiedRole === 'general'
            ? rawVerifiedRole
            : 'audit';
        const patch =
          body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
            ? (body.patch as ModuleBlueprintSyncPatch)
            : undefined;
        const result = await syncModuleBlueprint(cwd, {
          task_id: taskId,
          role: effectiveRole,
          circuit_yaml: typeof body.circuit_yaml === 'string' ? body.circuit_yaml : undefined,
          patch,
          summary: typeof body.summary === 'string' ? body.summary : undefined,
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        const status = err instanceof InvalidJsonBodyError || err instanceof SyntaxError ? 400 : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/workflow/eco/pin-swap' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : 'list';
        const callerRoleHeader = String(req.headers['x-eda-agent-role'] ?? body.role ?? '')
          .trim()
          .toLowerCase();
        if (
          (action === 'apply_blueprint' || action === 'apply_schematic') &&
          callerRoleHeader.startsWith('pcb_')
        ) {
          sendJson(403, {
            ok: false,
            code: 'pcb_cannot_mutate_schematic_eco',
            error: `角色 ${callerRoleHeader} 属于 PCB 侧，严禁直接执行 ${action} 修改原理图蓝图或原理图画布！请调用 subsession(action="request_sch_eco", eco_id="<eco_id>") 将 ECO 工单提交给 SCH 编排统一同步 circuit.yaml 并唤醒原本负责该模块的脚本返工，待其回调唤醒后再调 eda_eco_pin_swap(action="sync_to_pcb") 官方导入同步。`,
          });
          return true;
        }
        if (action === 'apply_schematic' && callerRoleHeader === 'orchestrator') {
          sendJson(403, {
            ok: false,
            code: 'orchestrator_must_delegate_schematic_rework',
            error:
              'SCH 编排主脑只负责同步 circuit.yaml 蓝图与派工，严禁直接写原理图画布！请先执行 apply_blueprint，再按 ECO 工单中列出的原脚本会话 ID 调用 subsession(action="message", session_id=...)（或 rework=true 重新派发 script）由原本负责的脚本完成原理图改线与页级验收。',
          });
          return true;
        }
        const allowedRoles =
          action === 'list' || action === 'inspect' || action === 'verify_pcb'
            ? ['pcb_floorplan', 'pcb_layout', 'pcb_review', 'orchestrator', 'script', 'audit', 'general']
            : action === 'sync_to_pcb'
              ? ['pcb_floorplan', 'general']
              : action === 'apply_blueprint'
                ? ['orchestrator', 'audit', 'general']
                : ['script', 'audit', 'general'];
        const rbac = reqCtx.enforceAgentRbac({ allowedRoles, body });
        if (!rbac.ok) return true;

        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        if (action === 'list') {
          const proposals = listPinSwapEcoProposals(cwd);
          sendJson(200, { ok: true, count: proposals.length, proposals });
          return true;
        }

        const ecoId = typeof body.eco_id === 'string' ? body.eco_id.trim() : '';
        if (!ecoId) {
          sendJson(400, { ok: false, error: `action="${action}" 必须提供 eco_id` });
          return true;
        }
        const eco = loadPinSwapEcoProposal(cwd, ecoId);
        if (!eco) {
          sendJson(404, { ok: false, error: `未找到 Pin-Swap ECO 提案：${ecoId}` });
          return true;
        }

        if (action === 'inspect') {
          sendJson(200, { ok: true, proposal: eco });
          return true;
        }

        if (action === 'apply_blueprint') {
          const res = await applyPinSwapToBlueprints(cwd, eco);
          sendJson(res.ok ? 200 : 400, {
            ok: res.ok,
            eco_id: res.eco.ecoId,
            status: res.eco.status,
            applied_tasks: res.appliedTasks,
            ...(res.error ? { error: res.error } : {}),
            ...(res.eco.schHandoffBrief ? { sch_handoff_brief: res.eco.schHandoffBrief } : {}),
          });
          return true;
        }

        if (action === 'apply_schematic') {
          const targetPage =
            typeof body.target_page === 'string' && body.target_page.trim()
              ? body.target_page.trim()
              : undefined;
          const dryRun = body.dry_run === true;
          const res = await reqCtx.withReqCanvasLock(
            () => applyPinSwapToLiveSchematic(serverCtx.bridge, cwd, eco, { targetPage, dryRun }),
            { operation: `eco_pin_swap_${ecoId}` },
          );
          sendJson(res.ok ? 200 : 400, {
            ok: res.ok,
            eco_id: res.eco.ecoId,
            status: res.eco.status,
            dry_run: res.dryRun,
            swapped_wires: res.swappedWires,
            swapped_flags_ports: res.swappedFlagsPorts,
            blocked_pins: res.blockedPins,
            ...(res.schHandoffBrief ? { sch_handoff_brief: res.schHandoffBrief } : {}),
            ...(res.error ? { error: res.error } : {}),
          });
          return true;
        }

        if (action === 'sync_to_pcb' || action === 'verify_pcb') {
          const requestedSession =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          let importResult: unknown;
          if (action === 'sync_to_pcb') {
            importResult = await serverCtx.pcbPatchService.runNativeOp({
              op: {
                action: 'import_changes',
                ...(typeof body.schematic_uuid === 'string' && body.schematic_uuid.trim()
                  ? { schematicUuid: body.schematic_uuid.trim() }
                  : {}),
                force: body.force !== false,
              },
              workspaceDir: cwd,
              session: requestedSession,
            });
          }
          const snap = await capturePcbSceneReadOnly(
            options.pcbCliOverride ?? serverCtx.bridge,
            serverCtx.withCanvasLock,
            requestedSession,
            cwd,
          );
          const verified = verifyPinSwapOnPcbScene(snap.scene, cwd, eco);
          sendJson(verified.ok ? 200 : 400, {
            ok: verified.ok,
            eco_id: verified.eco.ecoId,
            status: verified.eco.status,
            matched_pins: verified.matchedPins,
            total_pins: eco.pinRemaps.length,
            mismatches: verified.mismatches,
            ...(importResult !== undefined ? { import_result: importResult } : {}),
            ...(verified.ok
              ? { note: 'PCB 实板网表已全部对齐 ECO 换脚目标，可重建相关模块拼块或继续布线。' }
              : { error: `尚有 ${verified.mismatches.length} 根引脚在 PCB 实板上未更新（请先确认原理图已保存并同步至 PCB）` }),
          });
          return true;
        }

        sendJson(400, {
          ok: false,
          error: `不支持的 action="${action}"（允许：list / inspect / apply_blueprint / apply_schematic / sync_to_pcb / verify_pcb）`,
        });
      } catch (err) {
        const status = err instanceof InvalidJsonBodyError || err instanceof SyntaxError ? 400 : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/workflow/artifact' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const taskId = typeof body.task_id === 'string' && body.task_id.trim() ? body.task_id : undefined;
        const taskIds = Array.isArray(body.task_ids) ? body.task_ids.map(String) : undefined;
        const role =
          body.role === 'selection' ||
          body.role === 'script' ||
          body.role === 'orchestrator' ||
          body.role === 'audit'
            ? body.role
            : 'selection';
        type ArtifactInput = Parameters<typeof submitModuleArtifact>[1];
        const result = await submitModuleArtifact(cwd, {
          ...(taskId !== undefined ? { task_id: taskId } : {}),
          ...(taskIds !== undefined ? { task_ids: taskIds } : {}),
          role,
          circuit_yaml: typeof body.circuit_yaml === 'string' ? body.circuit_yaml : undefined,
          design_md: typeof body.design_md === 'string' ? body.design_md : undefined,
          report_md: typeof body.report_md === 'string' ? body.report_md : undefined,
          audit_scope: body.audit_scope === 'project' ? 'project' : body.audit_scope === 'page' ? 'page' : undefined,
          target_page: typeof body.target_page === 'string' ? body.target_page : undefined,
          verdict:
            body.verdict === 'pass' || body.verdict === 'fail' || body.verdict === 'pass_with_warnings'
              ? body.verdict
              : undefined,
          summary: typeof body.summary === 'string' ? body.summary : '',
          ...(body.script_status === 'blocked' || body.script_status === 'completed'
            ? { script_status: body.script_status }
            : {}),
          ...(typeof body.blocker_kind === 'string' && body.blocker_kind.trim()
            ? { blocker_kind: body.blocker_kind.trim() }
            : {}),
          ...(typeof body.suggested_fix === 'string' && body.suggested_fix.trim()
            ? { suggested_fix: body.suggested_fix.trim() }
            : {}),
          write_mode: body.write_mode === 'append' ? 'append' : 'replace',
          finalize: body.finalize !== false,
          ...(body.verification_checks &&
          typeof body.verification_checks === 'object' &&
          !Array.isArray(body.verification_checks)
            ? { verification_checks: body.verification_checks as ArtifactInput['verification_checks'] }
            : {}),
          ...(body.electrical_report &&
          typeof body.electrical_report === 'object' &&
          !Array.isArray(body.electrical_report)
            ? { electrical_report: body.electrical_report as ArtifactInput['electrical_report'] }
            : {}),
          ...(Array.isArray(body.electrical_reports)
            ? { electrical_reports: body.electrical_reports as ArtifactInput['electrical_reports'] }
            : {}),
          ...(Array.isArray(body.lcsc_verified_parts) ||
          (body.lcsc_verified_parts && typeof body.lcsc_verified_parts === 'object')
            ? { lcsc_verified_parts: body.lcsc_verified_parts as ArtifactInput['lcsc_verified_parts'] }
            : {}),
          ...(body.audit_rag_pack &&
          typeof body.audit_rag_pack === 'object' &&
          !Array.isArray(body.audit_rag_pack)
            ? { audit_rag_pack: body.audit_rag_pack as ArtifactInput['audit_rag_pack'] }
            : {}),
          ...(Array.isArray(body.audit_rag_candidates)
            ? { audit_rag_candidates: body.audit_rag_candidates as ArtifactInput['audit_rag_candidates'] }
            : {}),
          ...(body.audit_rag_budget &&
          typeof body.audit_rag_budget === 'object' &&
          !Array.isArray(body.audit_rag_budget)
            ? { audit_rag_budget: body.audit_rag_budget as ArtifactInput['audit_rag_budget'] }
            : {}),
          ...(typeof body.rag_human_confirmed === 'boolean'
            ? { rag_human_confirmed: body.rag_human_confirmed }
            : {}),
          ...(typeof body.rag_confirmed_snapshot_version === 'string'
            ? { rag_confirmed_snapshot_version: body.rag_confirmed_snapshot_version }
            : {}),
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        const status = err instanceof InvalidJsonBodyError || err instanceof SyntaxError ? 400 : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath.startsWith('/api/memory/')) {
      const memory = getPartsMemoryService();
      try {
        if (urlPath === '/api/memory/parts/search' && req.method === 'POST') {
          const body = await readJsonBody();
          const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : '';
          const validScopes = new Set(['all', 'private', 'pinned', 'verified', 'candidate', 'blacklisted']);
          const result = await memory.searchPartsMemory({
            query: typeof body.query === 'string' ? body.query : undefined,
            scope: validScopes.has(rawScope) ? (rawScope as never) : undefined,
            catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
            package: typeof body.package === 'string' ? body.package : undefined,
            basic_only: body.basic_only === true,
            verified_only: body.verified_only === true,
            include_blacklisted: body.include_blacklisted === true,
            dedupe_series: body.dedupe_series === true,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
          });
          if (result.ok && result.results.length > 0) {
            try {
              const lessons = getLessonSkillStore();
              const warnings = lessons.matchParts(
                result.results.map((r) => ({
                  lcsc_id: r.lcsc_id,
                  mpn: r.mpn,
                  catalog_code: r.catalog_code ?? '',
                })),
              );
              const warnById = new Map<string, string[]>();
              for (const w of warnings) {
                const arr = warnById.get(w.lcsc_id) ?? [];
                arr.push(`[${w.severity}] ${w.title}: ${w.summary}`);
                warnById.set(w.lcsc_id, arr);
              }
              for (const item of result.results) {
                const wl = warnById.get(item.lcsc_id);
                if (wl?.length) item.pitfall_warning = wl.join(' | ');
              }
            } catch {
              // non-fatal pitfall annotation
            }
          }
          sendJson(200, result);
          return true;
        }

        if (urlPath === '/api/memory/parts' && req.method === 'GET') {
          const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
          const q = parsedUrl.searchParams;
          const listed = memory.listParts({
            query: q.get('query') ?? undefined,
            pkg: q.get('pkg') ?? q.get('package') ?? undefined,
            library_type: q.get('library_type') ?? undefined,
            trust_level: q.get('trust_level') ?? undefined,
            include_blacklisted:
              q.get('include_blacklisted') === '1' || q.get('include_blacklisted') === 'true',
            offset: q.has('offset') ? Number(q.get('offset')) : undefined,
            limit: q.has('limit') ? Number(q.get('limit')) : undefined,
          });
          sendJson(200, { ok: true, total: listed.total, results: listed.items });
          return true;
        }

        if (urlPath === '/api/memory/parts' && req.method === 'POST') {
          const body = await readJsonBody();
          const rawItems = Array.isArray(body.items)
            ? body.items
            : Array.isArray(body.parts)
              ? body.parts
              : [body];
          const items = (rawItems as unknown[]).filter(
            (x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object',
          );
          const result = memory.importParts(items as never);
          sendJson(result.ok ? 200 : 400, result);
          return true;
        }

        const partMatch = /^\/api\/memory\/parts\/([^/]+)$/.exec(urlPath);
        if (partMatch && req.method === 'GET') {
          const found = memory.getPart(decodeURIComponent(partMatch[1]), true);
          if (!found) {
            sendJson(404, { ok: false, error: '未找到该物料或 lcsc_id 非法' });
            return true;
          }
          sendJson(200, { ok: true, part: found });
          return true;
        }
        if (partMatch && req.method === 'PATCH') {
          const body = await readJsonBody();
          const patched = memory.patchPart(decodeURIComponent(partMatch[1]), body as never);
          if (!patched) {
            sendJson(404, { ok: false, error: '未找到该物料或 lcsc_id 非法' });
            return true;
          }
          sendJson(200, { ok: true, part: patched });
          return true;
        }
        if (partMatch && req.method === 'DELETE') {
          const deleted = memory.deletePart(decodeURIComponent(partMatch[1]));
          sendJson(deleted ? 200 : 404, {
            ok: deleted,
            ...(deleted ? {} : { error: '未找到该物料或 lcsc_id 非法' }),
          });
          return true;
        }

        if (urlPath === '/api/memory/stats' && req.method === 'GET') {
          sendJson(200, { ok: true, ...memory.getStats() });
          return true;
        }

        if (urlPath === '/api/memory/unified-reindex' && req.method === 'POST') {
          const body = await readJsonBody();
          const job = memory.startUnifiedReindex({
            force: body.force === true,
            rebuildSeries: body.rebuildSeries === true,
            batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
          });
          sendJson(200, { ok: job.status !== 'error', job });
          return true;
        }

        if (urlPath === '/api/memory/unified-reindex/status' && req.method === 'GET') {
          sendJson(200, { ok: true, job: memory.getUnifiedReindexStatus() });
          return true;
        }

        if (urlPath === '/api/memory/reindex' && req.method === 'POST') {
          sendJson(200, { ok: true, ...(await memory.reindexActiveSpace()) });
          return true;
        }

        if (urlPath === '/api/memory/catalog-reindex' && req.method === 'POST') {
          const body = await readJsonBody();
          const status = memory.startCatalogSeriesReindex({
            rebuildSeries: body.rebuildSeries === true,
            force: body.force === true,
            batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
          });
          sendJson(200, { ok: status.status !== 'error', job: status });
          return true;
        }

        if (urlPath === '/api/memory/catalog-reindex/status' && req.method === 'GET') {
          sendJson(200, { ok: true, job: memory.getCatalogReindexStatus() });
          return true;
        }

        if (urlPath === '/api/memory/merge-package' && req.method === 'POST') {
          const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
          const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
          let tempPath: string | null = null;
          let targetDbPath = '';
          let filename = '';
          try {
            if (contentType.includes('application/octet-stream')) {
              const chunks: Buffer[] = [];
              for await (const chunk of req) {
                chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
              }
              const buf = Buffer.concat(chunks);
              if (buf.length < 16 || !buf.subarray(0, 16).equals(SQLITE_MAGIC)) {
                sendJson(400, { ok: false, error: '上传的文件不是有效的 SQLite 参数包 (.db)' });
                return true;
              }
              const hdrName = req.headers['x-filename'];
              filename =
                typeof hdrName === 'string' && hdrName.trim()
                  ? decodeURIComponent(hdrName.trim())
                  : 'package.db';
              tempPath = path.join(os.tmpdir(), `eda-merge-pack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
              await fs.writeFile(tempPath, buf);
              targetDbPath = tempPath;
            } else {
              const body = await readJsonBody();
              if (typeof body.db_path === 'string' && body.db_path.trim()) {
                targetDbPath = path.resolve(body.db_path.trim());
                filename = path.basename(targetDbPath);
                try {
                  const fh = await fs.open(targetDbPath, 'r');
                  try {
                    const hdr = Buffer.alloc(16);
                    const { bytesRead } = await fh.read(hdr, 0, 16, 0);
                    if (bytesRead < 16 || !hdr.equals(SQLITE_MAGIC)) {
                      sendJson(400, { ok: false, error: '指定路径不是有效的 SQLite 参数包 (.db)' });
                      return true;
                    }
                  } finally {
                    await fh.close();
                  }
                } catch {
                  sendJson(400, { ok: false, error: `找不到或无法读取参数包文件: ${targetDbPath}` });
                  return true;
                }
              } else if (typeof body.data_base64 === 'string' && body.data_base64.trim()) {
                const buf = Buffer.from(body.data_base64.trim(), 'base64');
                if (buf.length < 16 || !buf.subarray(0, 16).equals(SQLITE_MAGIC)) {
                  sendJson(400, { ok: false, error: '上传的 Base64 数据不是有效的 SQLite 参数包 (.db)' });
                  return true;
                }
                filename =
                  typeof body.filename === 'string' && body.filename.trim()
                    ? body.filename.trim()
                    : 'package.db';
                tempPath = path.join(os.tmpdir(), `eda-merge-pack-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
                await fs.writeFile(tempPath, buf);
                targetDbPath = tempPath;
              } else {
                sendJson(400, {
                  ok: false,
                  error: '请提供 db_path、data_base64 或直接以 application/octet-stream 上传 .db 文件',
                });
                return true;
              }
            }
            const report = memory.mergeKnowledgePackage(targetDbPath);
            sendJson(report.ok ? 200 : 400, {
              ...report,
              ...(filename ? { filename } : {}),
            });
          } finally {
            if (tempPath) {
              for (const suffix of ['', '-wal', '-shm']) {
                await fs.rm(`${tempPath}${suffix}`, { force: true }).catch(() => undefined);
              }
            }
          }
          return true;
        }

        if (urlPath === '/api/memory/export-private' && req.method === 'POST') {
          const body = await readJsonBody();
          const format = body.format === 'binary' ? 'binary' : 'json';
          const explicitOut = typeof body.out_path === 'string' && body.out_path.trim() ? path.resolve(body.out_path.trim()) : '';
          const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          const defaultFilename = `parts-private-backup-${stamp}.db`;
          const targetPath =
            explicitOut ||
            path.join(os.tmpdir(), `eda-private-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
          const filename = explicitOut ? path.basename(explicitOut) : defaultFilename;
          try {
            const exported = memory.exportPrivateAssets(targetPath);
            if (!exported.ok) {
              sendJson(500, { ok: false, error: exported.error ?? '导出私有资产失败' });
              return true;
            }
            const buf = await fs.readFile(exported.path);
            if (format === 'binary') {
              res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${filename}"`,
                'Cache-Control': 'no-store',
                'Content-Length': String(buf.byteLength),
              });
              res.end(buf);
              return true;
            }
            sendJson(200, {
              ok: true,
              path: explicitOut || filename,
              filename,
              bytes: exported.bytes,
              counts: exported.counts,
              data_base64: buf.toString('base64'),
            });
          } finally {
            if (!explicitOut) {
              for (const suffix of ['', '-wal', '-shm']) {
                await fs.rm(`${targetPath}${suffix}`, { force: true }).catch(() => undefined);
              }
            }
          }
          return true;
        }

        if (urlPath === '/api/memory/restore-seed' && req.method === 'POST') {
          const result = memory.restoreSeedVectors();
          sendJson(result.ok ? 200 : 404, result);
          return true;
        }

        if (urlPath === '/api/memory/compact' && req.method === 'POST') {
          sendJson(200, memory.compact());
          return true;
        }

        if (urlPath === '/api/memory/prune-spaces' && req.method === 'POST') {
          const body = await readJsonBody();
          const maxSpaces = typeof body.maxSpaces === 'number' ? body.maxSpaces : undefined;
          sendJson(200, { ok: true, ...memory.pruneSpaces(maxSpaces) });
          return true;
        }

        if (urlPath === '/api/memory/delete-space' && req.method === 'POST') {
          const body = await readJsonBody();
          const spaceId =
            typeof body.spaceId === 'string'
              ? body.spaceId
              : typeof body.space_id === 'string'
                ? body.space_id
                : '';
          const result = memory.deleteSpace(spaceId);
          sendJson(result.ok ? 200 : 400, { ...result, stats: memory.getStats() });
          return true;
        }

        if (urlPath === '/api/memory/test-embedding' && req.method === 'POST') {
          const body = await readJsonBody().catch(() => ({}));
          sendJson(200, await memory.testEmbedding(body as never));
          return true;
        }

        if (urlPath === '/api/memory/test-reranker' && req.method === 'POST') {
          const body = await readJsonBody().catch(() => ({}));
          sendJson(200, await memory.testReranker(body as never));
          return true;
        }

        if (urlPath === '/api/memory/test-summarizer' && req.method === 'POST') {
          const body = await readJsonBody().catch(() => ({}));
          sendJson(200, await memory.testSummarizer(body as never));
          return true;
        }
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }
  return false;
}
