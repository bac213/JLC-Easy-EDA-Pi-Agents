// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { formatMicroSummaryForApi, migrateLayoutGateTicket, formatMicroJudgeForApi } from '../pcbRouteHelpers.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { capturePcbSceneReadOnly, listPcbGuiSessions, probePcbWithoutOutline, resolvePcbGuiSession } from '../../pcb/layoutService.js';
import { estimateRecommendedBoardSizesMm } from '../../pcb/boardGeometry.js';
import { readPcbBrief, savePcbBrief, scanProjectForPcbHandoff } from '../../pcb/briefStore.js';
import { readOnlyPlacementsToMacroHints, readPcbFloorplan, saveSchematicLayoutHints } from '../../pcb/floorplanService.js';
import { detectLayoutDegradations, extractReviewMetrics, projectAnchorRelativeGeometry } from '../../pcb/localStageService.js';
import { analyzeAnchorSubcircuitGnn, analyzeBoardDecouplingGnn, type AnchorGnnPrior } from '../../pcb/gnnSubcircuit.js';
import type { MicroJudgeMode, MicroTierRequest } from '../../pcb/microLayoutPlacer.js';
import { readHeaderValue } from '../../runtime/agentIdentity.js';
import { collectSchematicPlacementsReadOnly } from '../../tools/edaInspectService.js';
import { evaluatePcbHandoffRagGate, type RagCandidate, type RagPack, type RagPackBudget } from '../../tools/dualRagPacker.js';

export async function handlePcbOverviewHandoffRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { options, agentIdentityRegistry, withCanvasLock, pcbGateRegistry, fetchEdaProjects, bridge, resolveWorkspaceForProject, pcbLayout, chatProposals } = serverCtx;
  const { req, res, urlPath, readJsonBody, resolvePcbBoardIdentity, sendJson, enforceAgentRbac } = reqCtx;

    if (urlPath === '/api/eda/projects' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      const force = (req.url ?? '').includes('force=1');
      const payload = await fetchEdaProjects(force);
      res.end(JSON.stringify(payload));
      return true;
    }

    if (urlPath === '/api/eda/pcb/overview' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          (typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : resolveWorkspaceForProject()) ?? undefined;
        const sessions = await listPcbGuiSessions(options.pcbCliOverride ?? bridge).catch(() => []);
        const brief = cwd ? readPcbBrief(cwd) : null;
        let activeBoard: Record<string, unknown> | undefined;
        let captureError: string | undefined;
        const requestedSession =
          typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        const resolvedForOverview =
          sessions.length > 0
            ? await resolvePcbGuiSession(options.pcbCliOverride ?? bridge, {
                preferredSession: requestedSession,
                workspaceDir: cwd ?? options.workspaceDir,
              }).catch(() => ({ picked: undefined, alive: sessions }))
            : { picked: undefined, alive: sessions };
        const effectiveOverviewSession = requestedSession ?? resolvedForOverview.picked?.id;
        if (sessions.length > 0 && effectiveOverviewSession) {
          try {
            const snap = await capturePcbSceneReadOnly(
              options.pcbCliOverride ?? bridge,
              withCanvasLock,
              effectiveOverviewSession,
              cwd ?? options.workspaceDir,
            );
            const boardW =
              Math.round((snap.scene.board.maxXNm - snap.scene.board.minXNm) / 10_000) / 100;
            const boardH =
              Math.round((snap.scene.board.maxYNm - snap.scene.board.minYNm) / 10_000) / 100;
            const selectedRefs = snap.scene.parts
              .filter((p) => snap.scene.selected.includes(p.id))
              .map((p) => p.ref);
            const nets = new Set<string>();
            let totalFootprintAreaMm2 = 0;
            let maxPartSpanMm = 0;
            for (const p of snap.scene.parts) {
              for (const pin of p.pins) if (pin.net) nets.add(pin.net);
              if (p.addIntoBom !== false) {
                const wMm = Math.max(0.4, (p.bounds.maxXNm - p.bounds.minXNm) / 1e6);
                const hMm = Math.max(0.4, (p.bounds.maxYNm - p.bounds.minYNm) / 1e6);
                totalFootprintAreaMm2 += wMm * hMm;
                maxPartSpanMm = Math.max(maxPartSpanMm, wMm, hMm);
              }
            }
            activeBoard = {
              session: snap.session,
              title: snap.title,
              pcb_id: snap.scene.target.pcb.slice(-8),
              pcb_uuid: snap.scene.target.pcb,
              project_uuid: snap.scene.target.project,
              has_board_outline: true,
              board_outline_kind: snap.scene.boardOutlineKind ?? 'rect',
              ...(snap.scene.boardAreaMm2 !== undefined ? { board_area_mm2: snap.scene.boardAreaMm2 } : {}),
              ...(snap.scene.boardHoles?.length ? { board_holes_count: snap.scene.boardHoles.length } : {}),
              board_mm: {
                min_x: Math.round((snap.scene.board.minXNm / 1e6) * 100) / 100,
                min_y: Math.round((snap.scene.board.minYNm / 1e6) * 100) / 100,
                max_x: Math.round((snap.scene.board.maxXNm / 1e6) * 100) / 100,
                max_y: Math.round((snap.scene.board.maxYNm / 1e6) * 100) / 100,
                width: boardW,
                height: boardH,
              },
              part_count: snap.scene.parts.length,
              net_count: nets.size,
              total_footprint_area_mm2: Math.round(totalFootprintAreaMm2 * 100) / 100,
              max_part_span_mm: Math.round(maxPartSpanMm * 100) / 100,
              recommended_board_sizes_mm: estimateRecommendedBoardSizesMm(totalFootprintAreaMm2, maxPartSpanMm),
              selected_refs: selectedRefs,
            };
          } catch (err) {
            captureError = err instanceof Error ? err.message : String(err);
            // If PCB is open but simply missing a board outline yet, probe component stats so PCB Orchestrator can discuss board size immediately
            if (/板框|Layer 11|边框层/i.test(captureError)) {
              try {
                const probe = await probePcbWithoutOutline(
                  options.pcbCliOverride ?? bridge,
                  withCanvasLock,
                  effectiveOverviewSession,
                  cwd ?? options.workspaceDir,
                );
                if (probe) {
                  activeBoard = probe as unknown as Record<string, unknown>;
                }
              } catch {
                /* keep captureError */
              }
            }
          }
        }
        const now = new Date();
        const currentDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const currentYearMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        sendJson(200, {
          ok: true,
          current_date: currentDate,
          current_year_month: currentYearMonth,
          sessions,
          ...(activeBoard ? { active_board: activeBoard } : {}),
          ...(captureError ? { capture_note: captureError } : {}),
          has_pcb_brief: Boolean(brief),
          ...(brief
            ? {
                brief_summary: {
                  source: brief.source,
                  project_name: brief.project_name,
                  modules: brief.modules.length,
                  nets: brief.nets.length,
                  peripherals: brief.decoupling_and_peripherals.length,
                  unverified_uncertain: brief.uncertain_items.filter((u) => !u.verified).length,
                },
              }
            : {}),
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/handoff/scan' && req.method === 'POST') {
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
        const includePcb = body.include_pcb !== false;
        const requestedSession =
          typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
        let pcbScene = undefined;
        let pcbNote: string | undefined;
        if (includePcb) {
          try {
            const snap = await capturePcbSceneReadOnly(
              options.pcbCliOverride ?? bridge,
              withCanvasLock,
              requestedSession,
              cwd ?? options.workspaceDir,
            );
            pcbScene = snap.scene;
          } catch (err) {
            pcbNote = err instanceof Error ? err.message : String(err);
          }
        }
        const scan = scanProjectForPcbHandoff(cwd, pcbScene);
        if (
          pcbScene &&
          ((scan.pcb?.decoupling_candidates?.length ?? 0) > 0 ||
            (scan.pcb?.anchors_and_ics?.length ?? 0) > 0)
        ) {
          try {
            const schPlacements = await collectSchematicPlacementsReadOnly(bridge, { maxPages: 12, timeoutMs: 2500 });
            const reqIdentity = agentIdentityRegistry.resolveRequestIdentity(
              req.headers,
              typeof body.role === 'string' ? body.role : undefined,
            );
            const callerRole = reqIdentity.ok ? (reqIdentity.identity?.role ?? null) : null;
            const canPersistHints =
              !callerRole ||
              callerRole === 'audit' ||
              callerRole === 'pcb_handoff' ||
              callerRole === 'pcb_floorplan' ||
              callerRole === 'general';
            if (cwd && canPersistHints && schPlacements.size > 0) {
              // Only persist hints when collected schematic refs significantly overlap the open PCB (prevents cross-project poisoning)
              const pcbRefSet = new Set(pcbScene.parts.map((p) => p.ref.trim().toUpperCase()));
              let overlap = 0;
              for (const k of schPlacements.keys()) {
                if (pcbRefSet.has(k.trim().toUpperCase())) overlap += 1;
              }
              if (overlap >= Math.min(3, Math.ceil(pcbRefSet.size * 0.3))) {
                saveSchematicLayoutHints(cwd, readOnlyPlacementsToMacroHints(schPlacements), pcbScene.target?.project);
              }
            }
            const gnnHints = await analyzeBoardDecouplingGnn(pcbScene, {
              schPlacements: schPlacements.size > 0 ? schPlacements : undefined,
            });
            if (gnnHints.size > 0 && scan.pcb) {
              for (const cand of scan.pcb.decoupling_candidates) {
                const hint = gnnHints.get(cand.ref.toUpperCase());
                if (hint) {
                  Object.assign(cand, {
                    gnn_role: hint.role,
                    gnn_confidence: hint.confidence,
                    gnn_schematic_used: hint.schematic_used,
                    gnn_top_owners: hint.top_owners,
                  });
                }
              }
              for (const passive of scan.pcb.signal_passives) {
                const hint = gnnHints.get(passive.ref.toUpperCase());
                if (hint) {
                  Object.assign(passive, {
                    gnn_role: hint.role,
                    gnn_confidence: hint.confidence,
                    gnn_schematic_used: hint.schematic_used,
                    gnn_top_owners: hint.top_owners,
                  });
                }
              }
            }
          } catch {
            /* GNN advisory hints are strictly best-effort */
          }
        }
        sendJson(200, { ok: true, ...scan, ...(pcbNote ? { pcb_note: pcbNote } : {}) });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/handoff/save' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        if (!enforceAgentRbac({ allowedRoles: ['audit', 'pcb_handoff', 'general'], body }).ok) {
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
        const hasPcbRag =
          body.pcb_rag_pack !== undefined ||
          body.pcbRagPack !== undefined ||
          body.pcb_rag_candidates !== undefined ||
          body.pcbRagCandidates !== undefined;
        let pcbRagResult: ReturnType<typeof evaluatePcbHandoffRagGate> | undefined;
        if (hasPcbRag) {
          const rawPack = (body.pcb_rag_pack ?? body.pcbRagPack) as RagPack | undefined;
          const rawCandidates = (body.pcb_rag_candidates ?? body.pcbRagCandidates) as RagCandidate[] | undefined;
          const rawBudget = (body.pcb_rag_budget ?? body.pcbRagBudget) as Partial<RagPackBudget> | undefined;
          const ragHumanConfirmed =
            typeof body.rag_human_confirmed === 'boolean'
              ? body.rag_human_confirmed
              : typeof body.ragHumanConfirmed === 'boolean'
                ? body.ragHumanConfirmed
                : undefined;
          const ragConfirmedSnapshotVersion =
            typeof body.rag_confirmed_snapshot_version === 'string'
              ? body.rag_confirmed_snapshot_version
              : typeof body.ragConfirmedSnapshotVersion === 'string'
                ? body.ragConfirmedSnapshotVersion
                : undefined;
          pcbRagResult = evaluatePcbHandoffRagGate({
            ...(rawPack && typeof rawPack === 'object' ? { pcbRagPack: rawPack } : {}),
            ...(Array.isArray(rawCandidates) ? { pcbRagCandidates: rawCandidates } : {}),
            ...(rawBudget && typeof rawBudget === 'object' ? { pcbRagBudget: rawBudget } : {}),
            ...(ragHumanConfirmed !== undefined ? { ragHumanConfirmed } : {}),
            ...(ragConfirmedSnapshotVersion !== undefined ? { ragConfirmedSnapshotVersion } : {}),
          });
          if (!pcbRagResult.gate.allowed) {
            sendJson(409, {
              ok: false,
              needs_human_confirm: true,
              error:
                pcbRagResult.gate.reason ??
                'PCB Handoff Dual-RAG 存在溢出硬锚或证据冲突，需人工确认快照版本后方可保存',
              rag_pack: {
                snapshotVersion: pcbRagResult.gate.snapshotVersion,
                droppedIds: pcbRagResult.gate.droppedIds,
                conflicts: pcbRagResult.gate.conflicts,
                warnings: pcbRagResult.gate.warnings,
                gateAllowed: false,
                gateReason: pcbRagResult.gate.reason,
                rejectedNonPcbCount: pcbRagResult.rejectedNonPcbCount,
              },
            });
            return true;
          }
        }
        const payload =
          typeof body.brief_yaml === 'string' && body.brief_yaml.trim()
            ? (await import('yaml')).parse(body.brief_yaml)
            : body.brief;
        const BRIEF_TOP_KEYS = new Set([
          'schema_version',
          'source',
          'project_name',
          'pcb_id',
          'generated_at',
          'modules',
          'nets',
          'decoupling_and_peripherals',
          'pin_functions',
          'uncertain_items',
          'dnp_refs',
          'notes',
        ]);
        const strippedUnknownKeys =
          payload && typeof payload === 'object' && !Array.isArray(payload)
            ? Object.keys(payload as Record<string, unknown>).filter((k) => !BRIEF_TOP_KEYS.has(k))
            : [];
        const saved = savePcbBrief(cwd, payload);
        let ragPackMeta: Record<string, unknown> | undefined;
        if (pcbRagResult) {
          const ragPackPath = path.join(cwd, '.eda-agent', 'pcb-handoff.rag-pack.json');
          await fs.mkdir(path.dirname(ragPackPath), { recursive: true });
          await fs.writeFile(
            ragPackPath,
            JSON.stringify(
              {
                snapshotVersion: pcbRagResult.gate.snapshotVersion,
                stage: 'pcb',
                packedIds: pcbRagResult.gate.packedIds,
                droppedIds: pcbRagResult.gate.droppedIds,
                dropped: pcbRagResult.pack.dropped,
                conflicts: pcbRagResult.pack.conflicts,
                warnings: pcbRagResult.gate.warnings,
                needsHumanConfirm: pcbRagResult.pack.needsHumanConfirm,
                gateAllowed: true,
                totalChars: pcbRagResult.pack.totalChars,
                rejectedNonPcbCount: pcbRagResult.rejectedNonPcbCount,
                createdAt: Date.now(),
              },
              null,
              2,
            ) + '\n',
            'utf8',
          );
          ragPackMeta = {
            snapshotVersion: pcbRagResult.gate.snapshotVersion,
            packedIds: pcbRagResult.gate.packedIds,
            droppedIds: pcbRagResult.gate.droppedIds,
            conflicts: pcbRagResult.gate.conflicts,
            warnings: pcbRagResult.gate.warnings,
            needsHumanConfirm: pcbRagResult.pack.needsHumanConfirm,
            gateAllowed: true,
            rejectedNonPcbCount: pcbRagResult.rejectedNonPcbCount,
            packPath: ragPackPath.replace(/\\/g, '/'),
          };
        }
        sendJson(200, {
          ok: true,
          yaml_path: saved.yamlPath,
          md_path: saved.mdPath,
          ...(ragPackMeta ? { rag_pack: ragPackMeta } : {}),
          ...(strippedUnknownKeys.length > 0
            ? {
                stripped_unknown_keys: strippedUnknownKeys,
                warnings: [
                  `以下非标准顶层字段未在 PcbBriefSchema 中定义，已忽略：${strippedUnknownKeys.join(', ')}（补充说明请统一写入顶层 notes，模块规则写入 modules[].layout_guidelines / refs / dnp_refs / archetype）。`,
                ],
              }
            : {}),
          summary: {
            source: saved.brief.source,
            project_name: saved.brief.project_name,
            modules: saved.brief.modules.length,
            nets: saved.brief.nets.length,
            peripherals: saved.brief.decoupling_and_peripherals.length,
            pin_functions: saved.brief.pin_functions.length,
            dnp_refs: saved.brief.dnp_refs.length,
            unverified_uncertain: saved.brief.uncertain_items.filter((u) => !u.verified).length,
          },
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
            error: `PcbBriefSchema 校验失败（共 ${zodIssues.length} 项）：${lines.join('；')}`,
            expected_schema:
              "顶层字段：{ schema_version:'pcb-brief/v1', source:'agent_contract'|'human_schematic'|'hybrid'(枚举字符串), project_name(必填), pcb_id?, modules:[{id,name,role?,archetype?:'ic_star'|'passive_array'|'power_loop'|'hybrid_bank',anchor_refs[],refs[],dnp_refs[],power_domains[],layout_guidelines:[string|{lesson_id?,rule}],isolation_note?,summary?}], nets:[{name,signal_class:'clock'|'diff_pair'|'analog_sensitive'|'rf'|'power_rail'|'power_gnd'|'high_speed'|'reset_ctrl'|'gpio'|'misc',priority:'critical'|'high'|'normal'|'low',module_ids[],source_pin?,sink_pins[],current_ma?,trace_width_mm?,clearance_mm?,diff_peer?,route_note?}], decoupling_and_peripherals:[{ref,value?,role:'decoupling'|'series'|'pullup'|'pulldown'|'rc_filter'|'bias'|'feed'|'termination'|'other',target_ic,target_pin?,target_pin_name?,net(必填),return_net?,priority_near?,dnp?,verified,uncertain_reason?}], pin_functions:[{ref,pin,name,net?,note?}], uncertain_items:[{id,target(必填),question(必填),candidates[],resolved_answer?,verified}], dnp_refs[], notes? }。推荐直接传结构化 JSON 对象参数 `brief`（免手写长 YAML 缩进错误）。",
          });
        } else {
          const msg = e instanceof Error ? e.message : String(e);
          sendJson(400, {
            ok: false,
            error: `${msg}（提示：若为长 YAML 缩进/语法错误，推荐改传结构化 JSON 对象参数 \`brief\`，由服务端自动序列化为合法 YAML）`,
          });
        }
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/brief' && req.method === 'GET') {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const cwd = reqUrl.searchParams.get('cwd')?.trim() || resolveWorkspaceForProject();
        if (!cwd) {
          sendJson(200, { ok: true, brief: null });
          return true;
        }
        sendJson(200, { ok: true, brief: readPcbBrief(cwd) });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/ticket-context' && (req.method === 'GET' || req.method === 'POST')) {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = req.method === 'POST' ? await readJsonBody() : undefined;
        const ticket =
          reqUrl.searchParams.get('ticket')?.trim() ||
          (typeof body?.ticket === 'string' ? body.ticket.trim() : '') ||
          '';
        if (
          !enforceAgentRbac({
            allowedRoles: ['pcb_layout', 'general'],
            body,
            query: reqUrl.searchParams,
            ticket: ticket || undefined,
            checkModuleScope: true,
          }).ok
        ) {
          return true;
        }
        const shouldRenew = reqUrl.searchParams.get('renew') === '1' || body?.renew === true;
        if (ticket && shouldRenew) {
          pcbLayout.renewTicket(ticket);
        }
        const ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
        if (!ctx) {
          const reqMod =
            (typeof body?.moduleId === 'string' && body.moduleId.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            undefined;
          const latestTicket = pcbLayout.getLatestTicketForSession(undefined, reqMod);
          sendJson(404, {
            ok: false,
            error: '当前预览票据已过期或不存在，请先在工作台重新读取选区',
            ...(latestTicket ? { latest_ticket: latestTicket } : {}),
          });
          return true;
        }
        const workspaceDir = resolveWorkspaceForProject(ctx.scene.target.project);
        const partNames = new Map<string, string>(
          ctx.scene.parts.filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
        );
        const degradations = detectLayoutDegradations(ctx.review, ctx.brief, ctx.constraints, partNames);
        let schematicPages: string[] = [];
        let likelySchematicPage: string | null = null;
        try {
          const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 3000)) as
            | Array<Record<string, unknown>>
            | undefined;
          if (Array.isArray(rawPages)) {
            schematicPages = rawPages
              .map((p) => (typeof p?.name === 'string' ? p.name.trim() : ''))
              .filter(Boolean);
            const anchorLow = ctx.review.anchor.ref.toLowerCase();
            if (anchorLow.length >= 2) {
              likelySchematicPage =
                schematicPages.find((n) => n.toLowerCase() === anchorLow) ??
                schematicPages.find((n) => n.toLowerCase().includes(anchorLow)) ??
                null;
            }
          }
        } catch {
          /* schematic page hint is best-effort */
        }
        sendJson(200, {
          ok: true,
          ticket,
          session: ctx.session,
          workspace_dir: workspaceDir,
          anchor_ref: ctx.review.anchor.ref,
          anchor_name: ctx.review.anchor.name,
          move_refs: ctx.review.moves.map((m) => m.ref),
          skipped_count: ctx.review.skipped.length,
          locked_refs: ctx.locked,
          has_brief: Boolean(ctx.brief),
          ...(schematicPages.length ? { schematic_pages: schematicPages } : {}),
          ...(likelySchematicPage ? { likely_schematic_page: likelySchematicPage } : {}),
          degradations,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }

    if (urlPath === '/api/eda/pcb/inspect-selection' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const rawLayoutMode =
          typeof body.layout_mode === 'string' && body.layout_mode.trim()
            ? body.layout_mode.trim()
            : typeof body.layoutMode === 'string' && body.layoutMode.trim()
              ? body.layoutMode.trim()
              : undefined;
        if (rawLayoutMode !== undefined && rawLayoutMode !== 'relaxed' && rawLayoutMode !== 'compact') {
          sendJson(400, { ok: false, error: `layout_mode 参数无效（期望 relaxed 或 compact，收到 ${rawLayoutMode}）` });
          return true;
        }
        const reqLayoutMode = rawLayoutMode as 'relaxed' | 'compact' | undefined;

        const rawMicroTier =
          typeof body.micro_tier === 'string' && body.micro_tier.trim()
            ? body.micro_tier.trim()
            : typeof body.microTier === 'string' && body.microTier.trim()
              ? body.microTier.trim()
              : undefined;
        if (rawMicroTier !== undefined && rawMicroTier !== 'auto' && rawMicroTier !== 'fast' && rawMicroTier !== 'turbo') {
          sendJson(400, { ok: false, error: `micro_tier 参数无效（期望 auto / fast / turbo，收到 ${rawMicroTier}）` });
          return true;
        }
        const reqMicroTier = rawMicroTier as MicroTierRequest | undefined;

        const rawJudgeMode =
          typeof body.judge_mode === 'string' && body.judge_mode.trim()
            ? body.judge_mode.trim()
            : typeof body.microJudgeMode === 'string' && body.microJudgeMode.trim()
              ? body.microJudgeMode.trim()
              : undefined;
        if (rawJudgeMode !== undefined && rawJudgeMode !== 'balanced' && rawJudgeMode !== 'copper') {
          sendJson(400, { ok: false, error: `judge_mode 参数无效（期望 balanced / copper，收到 ${rawJudgeMode}）` });
          return true;
        }
        const reqJudgeMode = rawJudgeMode as MicroJudgeMode | undefined;

        const reqMicroEnabled =
          typeof body.micro_enabled === 'boolean'
            ? body.micro_enabled
            : typeof body.microEnabled === 'boolean'
              ? body.microEnabled
              : undefined;

        const reqCandidateLabel =
          typeof body.candidate_label === 'string' && body.candidate_label.trim()
            ? body.candidate_label.trim()
            : undefined;

        const existingTicket =
          typeof body.ticket === 'string' && body.ticket.trim() ? body.ticket.trim() : undefined;
        const existingCtx = existingTicket ? pcbLayout.getTicketContext(existingTicket) : null;
        if (reqCandidateLabel && (!existingTicket || !existingCtx)) {
          const reqMod =
            (typeof body.module_id === 'string' && body.module_id.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            undefined;
          const latestTicket = pcbLayout.getLatestTicketForSession(undefined, reqMod);
          sendJson(400, {
            ok: false,
            error: !existingTicket
              ? '切换 candidate_label 必须同时传入有效的 live ticket（来自 eda_pcb_inspect_selection）'
              : '切换 candidate_label 失败：传入的 ticket 已过期或不存在',
            ...(latestTicket ? { latest_ticket: latestTicket } : {}),
          });
          return true;
        }

        const hasMutatingInspectParams = Boolean(
          reqCandidateLabel ||
            reqLayoutMode !== undefined ||
            reqMicroTier !== undefined ||
            reqJudgeMode !== undefined ||
            reqMicroEnabled !== undefined,
        );
        const reqModuleIdPre =
          (typeof body.module_id === 'string' && body.module_id.trim()) ||
          (typeof body.moduleId === 'string' && body.moduleId.trim()) ||
          readHeaderValue(req.headers, 'x-eda-module-id') ||
          '';
        const isTicketMutationOrGatedPreview =
          (Boolean(existingCtx && existingTicket) && hasMutatingInspectParams) ||
          (!existingCtx && Boolean(reqModuleIdPre && body.use_canvas_selection !== true));
        if (
          !enforceAgentRbac({
            allowedRoles: isTicketMutationOrGatedPreview
              ? ['pcb_layout', 'general']
              : ['pcb_layout', 'pcb_review', 'pcb_floorplan', 'general'],
            body,
            ticket: existingTicket,
            checkModuleScope: true,
            extraModuleId: existingCtx?.workOrder?.moduleId ?? (reqModuleIdPre || undefined),
            extraDispatchEpoch: existingTicket ? pcbLayout.getTicketGateContext(existingTicket)?.dispatchEpoch : undefined,
          }).ok
        ) {
          return true;
        }

        let pickedId: string;
        let pickedTitle = 'JLCEDA Pro';
        let ticket: string | null = null;
        let previewBriefEvidence: unknown = [];
        let previewPersistedConstraints: unknown = null;
        let previewVirtualAnchorMove: unknown = null;
        let previewModuleAnchors: unknown = null;
        let previewWorkOrderMode = false;
        let previewModuleId: string | null = null;
        let previewDispatchEpoch: number | null = null;
        let previewWorkOrderEngine: string | null = null;
        let switchedCandidate: string | null = null;
        let reusedLiveTicket = false;
        let ctx = existingCtx;
        let review: Parameters<typeof extractReviewMetrics>[0];

        if (existingCtx && existingTicket) {
          const wantsResample =
            !reqCandidateLabel &&
            (reqLayoutMode !== undefined ||
              reqMicroTier !== undefined ||
              reqJudgeMode !== undefined ||
              reqMicroEnabled !== undefined) &&
            existingCtx.ticketKind !== 'passive_array';
          if (reqCandidateLabel) {
            const switched = pcbLayout.switchTicketMicroCandidate(existingTicket, reqCandidateLabel);
            switchedCandidate = switched.switchedTo;
            reusedLiveTicket = false;
            pickedId = existingCtx.session;
            ticket = switched.ticket;
            migrateLayoutGateTicket(serverCtx, existingTicket, ticket);
            ctx = pcbLayout.getTicketContext(ticket);
            review = switched.review;
          } else if (wantsResample) {
            const resampled = (await pcbLayout({
              action: 'setLayoutMode',
              ticket: existingTicket,
              layoutMode: reqLayoutMode ?? existingCtx.layoutMode ?? 'relaxed',
              ...(reqMicroEnabled !== undefined ? { microEnabled: reqMicroEnabled } : {}),
              ...(reqMicroTier ? { microTier: reqMicroTier } : {}),
              ...(reqJudgeMode ? { microJudgeMode: reqJudgeMode } : {}),
            })) as Record<string, unknown>;
            pickedId = existingCtx.session;
            ticket = typeof resampled.ticket === 'string' ? resampled.ticket : null;
            if (ticket) migrateLayoutGateTicket(serverCtx, existingTicket, ticket);
            ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
            review = ctx?.review ?? (resampled.review as Parameters<typeof extractReviewMetrics>[0]);
            reusedLiveTicket = false;
          } else {
            // Reuse the workbench's live ticket cleanly without retiring/invalidating it!
            pcbLayout.renewTicket(existingTicket);
            reusedLiveTicket = true;
            pickedId = existingCtx.session;
            ticket = existingTicket;
            review = existingCtx.review;
          }
          const activeCtx = ctx ?? existingCtx;
          previewVirtualAnchorMove = activeCtx.virtualAnchorMove ?? null;
          previewModuleAnchors = activeCtx.moduleAnchors ?? null;
          previewWorkOrderMode = Boolean(activeCtx.workOrder);
          previewModuleId = activeCtx.workOrder?.moduleId ?? null;
          previewDispatchEpoch = (ticket ? pcbLayout.getTicketGateContext(ticket)?.dispatchEpoch : undefined) ?? null;
          previewWorkOrderEngine = activeCtx.ticketKind === 'passive_array' ? 'passive_array' : null;
          const anchorBody = activeCtx.scene.parts.find((p) => p.ref === review.anchor.ref);
          if (activeCtx.brief) {
            const { projectBriefForAnchor } = await import('../../pcb/briefStore.js');
            previewBriefEvidence = projectBriefForAnchor(
              activeCtx.brief,
              review.anchor.ref,
              review.moves.map((m) => m.ref),
              anchorBody?.pins,
            ).evidence;
          }
          previewPersistedConstraints = activeCtx.constraints
            ? {
                lockedRefs: activeCtx.constraints.locked_refs,
                protectedExits: activeCtx.constraints.protected_exits,
                priorityTargets: activeCtx.constraints.priority_targets,
              }
            : null;
        } else {
          const requested =
            typeof body.session === 'string' && body.session.trim() ? body.session.trim() : undefined;
          const wsForInspect =
            (typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : resolveWorkspaceForProject()) ??
            options.workspaceDir;
          const { picked, alive: sessions } = await resolvePcbGuiSession(options.pcbCliOverride ?? bridge, {
            preferredSession: requested,
            workspaceDir: wsForInspect,
          });
          if (!picked) {
            sendJson(400, {
              ok: false,
              error:
                sessions.length === 0
                  ? '未检测到打开的嘉立创 PCB 窗口，请先打开目标 PCB 后重试。'
                  : `检测到 ${sessions.length} 个嘉立创窗口，请先通过 session 指定目标窗口。`,
              sessions,
            });
            return true;
          }
          pickedId = picked.id;
          pickedTitle = picked.title;

          // Plan A · V4 Work-Order Zero-Selection Sandbox Mode + Live Micro Default (`layoutMode: 'relaxed'`):
          // Automatically scope by locked `ModuleWorkOrder`, stage off-board anchors into `regionBox`,
          // and run the full `Micro + Micro-Judge + Rust RELAXED + ROUTE3D` closed loop by default!
          const effectiveLayoutMode: 'relaxed' | 'compact' = reqLayoutMode ?? 'relaxed';
          const microBodyParams: Record<string, unknown> = {
            layoutMode: effectiveLayoutMode,
            ...(reqMicroEnabled !== undefined ? { microEnabled: reqMicroEnabled } : {}),
            ...(reqMicroTier ? { microTier: reqMicroTier } : {}),
            ...(reqJudgeMode ? { microJudgeMode: reqJudgeMode } : {}),
          };
          const reqModuleId =
            (typeof body.module_id === 'string' && body.module_id.trim()) ||
            (typeof body.moduleId === 'string' && body.moduleId.trim()) ||
            readHeaderValue(req.headers, 'x-eda-module-id') ||
            '';
          const reqAnchorRef =
            (typeof body.anchor_ref === 'string' && body.anchor_ref.trim()) ||
            (typeof body.anchorRef === 'string' && body.anchorRef.trim()) ||
            undefined;
          const useCanvasSelection = body.use_canvas_selection === true;
          let preview: Record<string, unknown> | null = null;

          if (reqModuleId && !useCanvasSelection) {
            const gateIdentity = resolvePcbBoardIdentity(body);
            const sched = pcbGateRegistry.get(gateIdentity);
            const lockedOrder = sched?.getLockedMacroWorkOrder(reqModuleId) ?? null;
            if (sched && lockedOrder) {
              const effectiveCwd =
                (typeof body.cwd === 'string' && body.cwd.trim()) ||
                gateIdentity.workspacePath ||
                resolveWorkspaceForProject() ||
                options.workspaceDir;
              const fp = effectiveCwd ? readPcbFloorplan(effectiveCwd) : null;
              const floorplanAnchors = (fp?.anchors ?? [])
                .filter((a) => typeof a.ref === 'string' && Number.isFinite(a.x_mm) && Number.isFinite(a.y_mm))
                .map((a) => ({
                  ref: a.ref,
                  x_mm: a.x_mm,
                  y_mm: a.y_mm,
                  ...(typeof a.rotation_deg === 'number' && Number.isFinite(a.rotation_deg)
                    ? { rotation: a.rotation_deg }
                    : {}),
                }));
              const rawEpochHeader = readHeaderValue(req.headers, 'x-eda-dispatch-epoch');
              const reqDispatchEpoch =
                typeof body.dispatch_epoch === 'number' && Number.isInteger(body.dispatch_epoch) && body.dispatch_epoch > 0
                  ? body.dispatch_epoch
                  : typeof body.dispatchEpoch === 'number' && Number.isInteger(body.dispatchEpoch) && body.dispatchEpoch > 0
                    ? body.dispatchEpoch
                    : rawEpochHeader && /^\d+$/.test(rawEpochHeader)
                      ? Number(rawEpochHeader)
                      : undefined;
              preview = await pcbLayout.previewWithGate({
                scheduler: sched,
                identity: sched.identity,
                moduleId: reqModuleId,
                ...(reqDispatchEpoch !== undefined ? { dispatchEpoch: reqDispatchEpoch } : {}),
                body: {
                  session: picked.id,
                  compare: true,
                  discover: true,
                  ...microBodyParams,
                  ...(reqAnchorRef ? { anchorRef: reqAnchorRef } : {}),
                  ...(floorplanAnchors.length > 0 ? { floorplanAnchors } : {}),
                },
              });
              previewWorkOrderMode = true;
              previewModuleId = reqModuleId;
              const gateMeta = preview.gate as { dispatchEpoch?: number } | undefined;
              if (typeof gateMeta?.dispatchEpoch === 'number' && gateMeta.dispatchEpoch > 0) {
                previewDispatchEpoch = gateMeta.dispatchEpoch;
              }
              if (typeof preview.workOrderEngine === 'string') {
                previewWorkOrderEngine = preview.workOrderEngine;
              }
              if (preview.ok === false) {
                const diag = preview.arrayDiagnostics as { message?: string } | undefined;
                sendJson(422, {
                  ok: false,
                  work_order_mode: true,
                  module_id: reqModuleId,
                  error: diag?.message ?? `工单 ${reqModuleId} 局部排布预检未通过`,
                  ...(preview.arrayDiagnostics ? { array_diagnostics: preview.arrayDiagnostics } : {}),
                  ...(preview.passiveArrayMetrics ? { passive_array_metrics: preview.passiveArrayMetrics } : {}),
                });
                return true;
              }
            }
          }

          if (!preview) {
            preview = (await pcbLayout({
              action: 'preview',
              session: picked.id,
              compare: true,
              discover: true,
              ...microBodyParams,
            })) as Record<string, unknown>;
          }

          ticket = typeof preview.ticket === 'string' ? preview.ticket : null;
          if (ticket && previewWorkOrderMode && previewModuleId) {
            migrateLayoutGateTicket(serverCtx, undefined, ticket);
          }
          ctx = ticket ? pcbLayout.getTicketContext(ticket) : null;
          review = ctx?.review ?? (preview.review as Parameters<typeof extractReviewMetrics>[0]);
          previewBriefEvidence = preview.briefEvidence ?? [];
          previewPersistedConstraints = preview.persistedConstraints ?? null;
          previewVirtualAnchorMove = preview.virtualAnchorMove ?? ctx?.virtualAnchorMove ?? null;
          previewModuleAnchors = preview.moduleAnchors ?? ctx?.moduleAnchors ?? null;
        }

        const partNames = new Map<string, string>(
          (ctx?.scene.parts ?? []).filter((p) => p.name).map((p) => [p.ref.toUpperCase(), p.name!]),
        );
        const degradations = detectLayoutDegradations(review, ctx?.brief, ctx?.constraints, partNames);
        const metrics = extractReviewMetrics(review);
        const previewPngBase64 = ticket ? await pcbLayout.renderTicketPreviewPng(ticket) : undefined;
        const sourceSessionId =
          typeof body.source_session_id === 'string' && body.source_session_id.trim()
            ? body.source_session_id.trim()
            : undefined;
        const geom = ctx ? projectAnchorRelativeGeometry(ctx.scene, review) : null;
        const proposal = ticket
          ? chatProposals.add({
              session: pickedId,
              ticket,
              anchorRef: review.anchor.ref,
              kind: 'inspection',
              summary: `${review.anchor.ref} 局部选区快照：拟放 ${review.moves.length} 件，保留 ${review.skipped.length} 件`,
              sourceSessionId,
              planSnapshot: ctx?.plan,
              degradations,
              previewPngBase64,
            })
          : null;
        const workbenchUrl = `/pcb-layout?session=${encodeURIComponent(pickedId)}${proposal ? `&proposal=${encodeURIComponent(proposal.id)}` : ''}`;
        let inspectSchPages: string[] = [];
        let inspectLikelyPage: string | null = null;
        try {
          const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 3000)) as
            | Array<Record<string, unknown>>
            | undefined;
          if (Array.isArray(rawPages)) {
            inspectSchPages = rawPages
              .map((p) => (typeof p?.name === 'string' ? p.name.trim() : ''))
              .filter(Boolean);
            const anchorLow = review.anchor.ref.toLowerCase();
            if (anchorLow.length >= 2) {
              inspectLikelyPage =
                inspectSchPages.find((n) => n.toLowerCase() === anchorLow) ??
                inspectSchPages.find((n) => n.toLowerCase().includes(anchorLow)) ??
                null;
            }
          }
        } catch {
          /* schematic page hint is best-effort */
        }
        let gnnPrior: AnchorGnnPrior | null = null;
        if (ctx?.scene) {
          try {
            const schPlacements = await collectSchematicPlacementsReadOnly(bridge, { maxPages: 12, timeoutMs: 2000 });
            gnnPrior = await analyzeAnchorSubcircuitGnn(ctx.scene, review.anchor.ref, {
              focusRefs: review.moves.map((m) => m.ref),
              skippedRefs: review.skipped.map((s) => s.ref),
              schPlacements: schPlacements.size > 0 ? schPlacements : undefined,
              topK: 3,
            });
          } catch {
            /* GNN prior is strictly best-effort */
          }
        }
        const microJudgeReport =
          ctx?.microJudge && (!reqJudgeMode || ctx.microJudge.judge_model_id === (reqJudgeMode === 'copper' ? 'micro_judge_copper' : 'micro_judge_balanced'))
            ? ctx.microJudge
            : ticket
              ? (await pcbLayout.evaluateTicketMicroJudge(ticket, undefined, { judgeMode: reqJudgeMode }).catch(() => null))?.report ?? null
              : null;
        sendJson(200, {
          ok: true,
          reused_live_ticket: reusedLiveTicket,
          layout_mode: ctx?.layoutMode ?? (reqLayoutMode ?? 'relaxed'),
          ...(switchedCandidate ? { switched_candidate: switchedCandidate } : {}),
          ...(ctx?.microMetrics ? { micro_summary: formatMicroSummaryForApi(ctx.microMetrics) } : {}),
          ...(microJudgeReport ? { micro_judge: formatMicroJudgeForApi(microJudgeReport) } : {}),
          ...(previewWorkOrderMode
            ? {
                work_order_mode: true,
                module_id: previewModuleId,
                ...(previewDispatchEpoch !== null ? { dispatch_epoch: previewDispatchEpoch } : {}),
                ...(previewWorkOrderEngine ? { work_order_engine: previewWorkOrderEngine } : {}),
              }
            : {}),
          ...(previewVirtualAnchorMove ? { virtual_anchor_move: previewVirtualAnchorMove } : {}),
          ...(Array.isArray(previewModuleAnchors) && previewModuleAnchors.length > 0
            ? { module_anchors: previewModuleAnchors }
            : {}),
          session: pickedId,
          session_title: pickedTitle,
          ticket,
          proposal_id: proposal?.id ?? null,
          workbench_url: workbenchUrl,
          ...(inspectSchPages.length
            ? {
                schematic_pages: inspectSchPages,
                ...(inspectLikelyPage ? { likely_schematic_page: inspectLikelyPage } : {}),
                schematic_render_hint: `看局部原理图请调用 eda_render_schematic({ ref: "${review.anchor.ref}"${inspectLikelyPage ? `, page: "${inspectLikelyPage}"` : ''} })（在 PCB 页务必传 ref 或 page，不可都省略）`,
              }
            : {}),
          ...(gnnPrior
            ? {
                gnn_prior: {
                  ...gnnPrior,
                  roles: gnnPrior.roles.map(({ role_probs: _rp, placement_prior, ...rest }) => ({
                    ...rest,
                    ...(placement_prior
                      ? {
                          placement_prior: {
                            pred_dist_mm: placement_prior.pred_dist_mm,
                            orient: placement_prior.orient,
                            chain_rank: placement_prior.chain_rank,
                            same_layer_prob: placement_prior.same_layer_prob,
                          },
                        }
                      : {}),
                  })),
                },
              }
            : {}),
          ...(geom ? { coord_convention: geom.coord_convention, gap_mm: geom.gap_mm } : {}),
          anchor: {
            ref: review.anchor.ref,
            name: review.anchor.name,
            dnp: review.anchor.dnp,
            ...(geom ? { bounds_mm: geom.anchor_bounds_mm, pins: geom.anchor_pins } : {}),
          },
          metrics,
          degradations,
          moves: review.moves.map((m) => {
            const g = geom?.moves_by_ref.get(m.ref);
            return {
              ref: m.ref,
              name: partNames.get(m.ref.toUpperCase()),
              net: m.net,
              target_pin: m.target,
              mm: Math.round(m.mm * 100) / 100,
              rotation: m.rotation,
              rotatable: m.rotatable,
              dnp: m.dnp,
              ...(g
                ? {
                    center_mm: g.center_mm,
                    size_mm: g.size_mm,
                    bounds_mm: g.bounds_mm,
                    target_pin_xy_mm: g.target_pin_xy_mm,
                    pads: g.pads,
                  }
                : {}),
            };
          }),
          ...(geom
            ? {
                nearby_obstacles: geom.nearby_obstacles,
                assembly_clearances: geom.assembly_clearances,
              }
            : {}),
          skipped: review.skipped.slice(0, 40),
          routes_summary: {
            local_total: (review.routes ?? []).filter((r) => r.kind === 'local').length,
            local_blocked: (review.routes ?? []).filter((r) => r.kind === 'local' && Boolean(r.reason)).length,
            exit_total: (review.routes ?? []).filter((r) => r.kind === 'exit').length,
            exit_blocked: (review.routes ?? []).filter((r) => r.kind === 'exit' && Boolean(r.reason)).length,
            blocked_items: (review.routes ?? [])
              .filter((r) => Boolean(r.reason))
              .map((r) => ({ kind: r.kind, ref: r.ref, pin: r.pin, net: r.net, reason: r.reason })),
          },
          brief_evidence: previewBriefEvidence,
          persisted_constraints: previewPersistedConstraints,
          preview_png_base64: previewPngBase64,
        });
      } catch (e) {
        sendJson(400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
  return false;
}
