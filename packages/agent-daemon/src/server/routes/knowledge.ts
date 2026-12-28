// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { InvalidJsonBodyError, ALLOWED_MODULE_SOURCE_TYPES, ALLOWED_MODULE_TRUST_LEVELS, MAX_KNOWLEDGE_SEARCH_LIMIT, clampKnowledgeLimit } from '../httpHelpers.js';
import { formatCompactRagContext, browseDistilledPack, getDistilledRagPackMeta, searchDesignSchemes, searchDesignSchemesHybrid, searchPairedSubmodules, searchPairedSubmodulesHybrid, searchProjectSchemes, searchRecurringPitfalls, type DistilledDomain } from '../../tools/distilledRagPack.js';
import { searchParts } from '../../tools/partsService.js';
import { collectWorkspaceExistingRefs } from '../../tools/workflowService.js';
import { getPartsMemoryService } from '../../tools/partsMemoryService.js';
import { getSubcircuitStore, type ModuleDomain, type ModuleSourceType, type ModuleTrustLevel, type VerificationReceipt } from '../../tools/subcircuitStore.js';
import { getLessonSkillStore, isValidLessonStage, VALID_LESSON_STAGES, type LessonKind, type LessonSeverity, type LessonStage, type LessonTrustLevel } from '../../tools/lessonSkillStore.js';

export async function handleKnowledgeRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { options, bridge } = serverCtx;
  const { req, res, urlPath, readJsonBody, sendJson, enforceAgentRbac } = reqCtx;

    if (urlPath.startsWith('/api/knowledge/')) {
      try {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = req.method === 'POST' || req.method === 'PATCH' ? await readJsonBody() : {};
        const buildModuleDocText = (m: {
          title: string;
          domain: string;
          summary: string;
          key_tradeoffs: string;
          input_rails: string[];
          output_rails: string[];
          interfaces: string[];
          core_lcsc_ids: string[];
        }): string =>
          [
            m.title,
            m.domain,
            m.summary,
            m.key_tradeoffs,
            m.input_rails.join(' '),
            m.output_rails.join(' '),
            m.interfaces.join(' '),
            m.core_lcsc_ids.join(' '),
          ]
            .filter(Boolean)
            .join(' | ');

        const buildLessonDocText = (l: {
          lesson_id: string;
          kind: string;
          title: string;
          tags: string[];
          scenario: string;
          pitfall: string;
          remedy: string;
          body: string;
          mpn_patterns: string[];
          net_patterns: string[];
        }): string =>
          [
            l.title,
            l.kind,
            l.tags.join(' '),
            l.scenario,
            l.kind === 'guideline' ? l.body.slice(0, 1200) : `${l.pitfall} ${l.remedy}`,
            l.mpn_patterns.join(' '),
            l.net_patterns.join(' '),
          ]
            .filter(Boolean)
            .join(' | ');

        if (urlPath === '/api/knowledge/modules' && req.method === 'GET') {
          const store = getSubcircuitStore();
          const domainParam = reqUrl.searchParams.get('domain')?.trim() || '';
          const minTrustParam = reqUrl.searchParams.get('min_trust')?.trim() || '';
          const queryParam = reqUrl.searchParams.get('query')?.trim() || '';
          const limit = Math.max(1, Math.min(200, Number(reqUrl.searchParams.get('limit') ?? 100) || 100));
          const domain = domainParam ? (domainParam as ModuleDomain) : undefined;
          const minTrust = minTrustParam ? (minTrustParam as ModuleTrustLevel) : undefined;
          const items = queryParam
            ? store.searchModules({ query: queryParam, domain, min_trust: minTrust, limit }).map((h) => h.module)
            : store.listModules({ domain, min_trust: minTrust, limit });
          sendJson(200, { ok: true, total: items.length, modules: items });
          return true;
        }
        if (urlPath === '/api/knowledge/distilled' && req.method === 'GET') {
          // Read-only browse of the distilled RAG pack (submodules / schemes / project_schemes) for the Pinion panel.
          const sp = reqUrl.searchParams;
          const rawCol = sp.get('collection')?.trim();
          const collection =
            rawCol === 'schemes'
              ? 'schemes'
              : rawCol === 'project_schemes'
                ? 'project_schemes'
                : 'submodules';
          const result = browseDistilledPack({
            collection,
            query: sp.get('query')?.trim() || undefined,
            domain: sp.get('domain')?.trim() || undefined,
            l2Category: sp.get('l2')?.trim() || undefined,
            id: sp.get('id')?.trim() || undefined,
            limit: Number(sp.get('limit') ?? 50) || 50,
            offset: Number(sp.get('offset') ?? 0) || 0,
          });
          sendJson(200, { ok: true, ...result });
          return true;
        }
        if (urlPath === '/api/knowledge/modules/seed' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const res = store.seedDefaultModules();
          sendJson(200, { ok: true, ...res, total: store.listModules({ limit: 200 }).length });
          return true;
        }
        if (
          req.method === 'POST' &&
          urlPath.startsWith('/api/knowledge/modules/') &&
          urlPath.endsWith('/verify')
        ) {
          const rawMid = urlPath.slice('/api/knowledge/modules/'.length, -'/verify'.length);
          const moduleId = decodeURIComponent(rawMid).trim();
          if (!moduleId || moduleId.includes('/')) {
            sendJson(400, { ok: false, error: '无效的 module_id' });
            return true;
          }
          const rawReceipt = (
            body.receipt && typeof body.receipt === 'object' && !Array.isArray(body.receipt)
              ? body.receipt
              : body
          ) as Record<string, unknown>;
          const receiptModuleId =
            typeof rawReceipt.moduleId === 'string' && rawReceipt.moduleId.trim()
              ? rawReceipt.moduleId.trim()
              : moduleId;
          if (receiptModuleId !== moduleId) {
            sendJson(400, {
              ok: false,
              error: `路径 module_id (${moduleId}) 与回执 moduleId (${receiptModuleId}) 不一致`,
            });
            return true;
          }
          const store = getSubcircuitStore();
          const result = store.commitVerifiedModule({
            ...(rawReceipt as unknown as VerificationReceipt),
            moduleId,
          });
          if (!result.ok) {
            const status =
              result.reason === 'module_not_found'
                ? 404
                : result.reason === 'content_hash_mismatch' ||
                    result.reason === 'board_evidence_content_hash_mismatch'
                  ? 409
                  : 400;
            sendJson(status, { ...result, module_id: moduleId });
            return true;
          }
          const updated = store.getModule(moduleId);
          if (updated) {
            getPartsMemoryService().embedEntityInBackground({
              entityType: 'module',
              entityId: updated.module_id,
              partitionKey: updated.domain,
              contentHash: updated.content_hash,
              docText: buildModuleDocText(updated),
            });
          }
          sendJson(200, {
            ...result,
            module_id: moduleId,
            ...(updated ? { module: updated } : {}),
          });
          return true;
        }
        if (
          urlPath.startsWith('/api/knowledge/modules/') &&
          !['/api/knowledge/modules/search', '/api/knowledge/modules/instantiate', '/api/knowledge/modules/ingest', '/api/knowledge/modules/seed'].includes(urlPath)
        ) {
          const moduleId = decodeURIComponent(urlPath.slice('/api/knowledge/modules/'.length)).trim();
          const store = getSubcircuitStore();
          if (req.method === 'GET') {
            const mod = store.getModule(moduleId);
            if (!mod) {
              sendJson(404, { ok: false, error: `未找到子电路模块: ${moduleId}` });
              return true;
            }
            sendJson(200, { ok: true, module: mod });
            return true;
          }
          if (req.method === 'PATCH') {
            if (body.source_type !== undefined) {
              const normSrc =
                typeof body.source_type === 'string' ? body.source_type.trim().toLowerCase() : '';
              if (!ALLOWED_MODULE_SOURCE_TYPES.has(normSrc as ModuleSourceType)) {
                sendJson(400, {
                  ok: false,
                  error: `非法 source_type: ${String(body.source_type)}，允许值: ${Array.from(ALLOWED_MODULE_SOURCE_TYPES).join(' | ')}`,
                });
                return true;
              }
            }
            if (body.trust_level !== undefined) {
              if (
                typeof body.trust_level !== 'string' ||
                !ALLOWED_MODULE_TRUST_LEVELS.has(body.trust_level as ModuleTrustLevel)
              ) {
                sendJson(400, {
                  ok: false,
                  error: `非法 trust_level: ${String(body.trust_level)}`,
                });
                return true;
              }
              if (body.trust_level === 'verified' || body.trust_level === 'board_proven') {
                sendJson(409, {
                  ok: false,
                  error:
                    '禁止无验证回执直接提升至 verified / board_proven，请调用 POST /api/knowledge/modules/:id/verify 提交 VerificationReceipt',
                  code: 'unreceipted_trust_escalation',
                  requested_trust_level: body.trust_level,
                  required_endpoint: `/api/knowledge/modules/${encodeURIComponent(moduleId)}/verify`,
                });
                return true;
              }
            }
            const updated = store.patchModule(moduleId, {
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(typeof body.domain === 'string' ? { domain: body.domain as ModuleDomain } : {}),
              ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
              ...(typeof body.key_tradeoffs === 'string' ? { key_tradeoffs: body.key_tradeoffs } : {}),
              ...(typeof body.trust_level === 'string' ? { trust_level: body.trust_level as ModuleTrustLevel } : {}),
              ...(Array.isArray(body.input_rails) ? { input_rails: body.input_rails.map(String) } : {}),
              ...(Array.isArray(body.output_rails) ? { output_rails: body.output_rails.map(String) } : {}),
              ...(Array.isArray(body.interfaces) ? { interfaces: body.interfaces.map(String) } : {}),
            });
            if (!updated) {
              sendJson(404, { ok: false, error: `未找到子电路模块: ${moduleId}` });
              return true;
            }
            getPartsMemoryService().embedEntityInBackground({
              entityType: 'module',
              entityId: updated.module_id,
              partitionKey: updated.domain,
              contentHash: updated.content_hash,
              docText: buildModuleDocText(updated),
            });
            sendJson(200, { ok: true, module: updated });
            return true;
          }
          if (req.method === 'DELETE') {
            const deleted = store.deleteModule(moduleId);
            if (deleted) {
              try {
                getPartsMemoryService().getStore().deleteEntityEmbedding('module', moduleId);
              } catch {
                // ignore
              }
            }
            sendJson(deleted ? 200 : 404, {
              ok: deleted,
              ...(deleted ? { deleted: moduleId } : { error: `未找到子电路模块: ${moduleId}` }),
            });
            return true;
          }
        }
        if (urlPath === '/api/knowledge/schemes/search' && req.method === 'POST') {
          if (
            !enforceAgentRbac({
              allowedRoles: ['orchestrator', 'selection', 'audit', 'pcb_handoff', 'general'],
              body,
            }).ok
          ) {
            return true;
          }
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const domain = typeof body.domain === 'string' && body.domain.trim()
            ? (body.domain.trim() as DistilledDomain)
            : undefined;
          const limit = clampKnowledgeLimit(body.limit, 5, MAX_KNOWLEDGE_SEARCH_LIMIT);
          const useHybrid = body.hybrid !== false;
          const packPath = typeof body.pack_path === 'string' && body.pack_path.trim()
            ? body.pack_path.trim()
            : undefined;
          const searchOpts = {
            ...(domain ? { domain } : {}),
            limit,
            ...(packPath ? { packPath } : {}),
          };
          const res = useHybrid
            ? await searchDesignSchemesHybrid(query, searchOpts)
            : searchDesignSchemes(query, searchOpts);
          const includeCompact = body.compact_context === true;
          const includeProjects = body.include_projects !== false;
          const projectLimit = clampKnowledgeLimit(body.project_limit, 2, 6);
          const projRes =
            includeProjects && query
              ? searchProjectSchemes(query, {
                  limit: projectLimit,
                  ...(packPath ? { packPath } : {}),
                })
              : null;
          sendJson(200, {
            ok: true,
            limit,
            max_limit: MAX_KNOWLEDGE_SEARCH_LIMIT,
            ...res,
            ...(projRes && projRes.hits.length > 0 ? { project_schemes: projRes.hits } : {}),
            meta: getDistilledRagPackMeta(packPath),
            ...(includeCompact ? { compact_context: formatCompactRagContext(res.hits) } : {}),
          });
          return true;
        }
        if (urlPath === '/api/knowledge/modules/search' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const domain = typeof body.domain === 'string' ? (body.domain as ModuleDomain) : undefined;
          const minTrust = typeof body.min_trust === 'string' ? (body.min_trust as ModuleTrustLevel) : undefined;
          const limit = clampKnowledgeLimit(body.limit, 5, MAX_KNOWLEDGE_SEARCH_LIMIT);
          const includeDistilled = body.include_distilled === true || typeof body.distilled_limit === 'number';
          const distilledLimit = clampKnowledgeLimit(body.distilled_limit, limit, MAX_KNOWLEDGE_SEARCH_LIMIT);
          const distilledDomain =
            typeof body.distilled_domain === 'string' && body.distilled_domain.trim()
              ? (body.distilled_domain.trim() as DistilledDomain)
              : undefined;
          const fetchDistilled = async () => {
            if (!includeDistilled) return undefined;
            const dOpts = {
              ...(distilledDomain ? { domain: distilledDomain } : {}),
              limit: distilledLimit,
            };
            return body.distilled_hybrid === false
              ? searchPairedSubmodules(query, dOpts)
              : await searchPairedSubmodulesHybrid(query, dOpts);
          };

          const ftsHits = store.searchModules({ query, domain, min_trust: minTrust, limit: Math.max(limit * 3, 15) });
          if (!query) {
            const distilled = await fetchDistilled();
            sendJson(200, {
              ok: true,
              limit,
              max_limit: MAX_KNOWLEDGE_SEARCH_LIMIT,
              results: ftsHits.slice(0, limit),
              ...(distilled
                ? {
                    distilled_limit: distilledLimit,
                    distilled_modules: distilled.hits,
                    distilled_total: distilled.totalCandidates,
                  }
                : {}),
            });
            return true;
          }
          const corpus = store.listModules({ domain, min_trust: minTrust, limit: 150 });
          const [hybrid, distilled] = await Promise.all([
            getPartsMemoryService().hybridRankEntities({
              entityType: 'module',
              query,
              corpus: corpus.map((m) => ({
                id: m.module_id,
                partitionKey: m.domain,
                contentHash: m.content_hash,
                docText: buildModuleDocText(m),
                item: m,
              })),
              ftsHits: ftsHits.map((h) => ({ id: h.module.module_id, score: h.score })),
              limit,
            }),
            fetchDistilled(),
          ]);
          sendJson(200, {
            ok: true,
            limit,
            max_limit: MAX_KNOWLEDGE_SEARCH_LIMIT,
            results: hybrid.results.map((r) => ({
              module: r.item,
              score: r.score,
              match_sources: r.sources,
              ...(r.rerank_score !== undefined ? { rerank_score: r.rerank_score } : {}),
            })),
            reranked: hybrid.reranked,
            ...(hybrid.degraded_reason ? { degraded_reason: hybrid.degraded_reason } : {}),
            ...(distilled
              ? {
                  distilled_limit: distilledLimit,
                  distilled_modules: distilled.hits,
                  distilled_total: distilled.totalCandidates,
                }
              : {}),
          });
          return true;
        }
        if (urlPath === '/api/knowledge/modules/instantiate' && req.method === 'POST') {
          const store = getSubcircuitStore();
          const moduleId = typeof body.module_id === 'string' ? body.module_id.trim() : '';
          if (!moduleId) {
            sendJson(400, { ok: false, error: '缺少 module_id' });
            return true;
          }
          const cwdForInst =
            typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
          const mergedExistingRefs = new Set<string>(
            Array.isArray(body.existing_refs) ? body.existing_refs.map((r) => String(r).trim()).filter(Boolean) : [],
          );
          if (cwdForInst) {
            try {
              const wsRefs = await collectWorkspaceExistingRefs(cwdForInst);
              for (const existingRef of wsRefs.ownerByRef.keys()) {
                mergedExistingRefs.add(existingRef);
              }
            } catch {
              // Non-fatal: proceed with caller-provided existing_refs
            }
          }
          const result = await store.instantiateModule(moduleId, {
            ref_block_start: typeof body.ref_block_start === 'number' ? body.ref_block_start : undefined,
            existing_refs: Array.from(mergedExistingRefs),
            verifyLiveParts: async (lcscIds) => {
              const map = new Map<string, { stock: number | null; library_type?: string; eda_device_uuid?: string }>();
              if (lcscIds.length === 0) return map;
              const live = await searchParts(bridge, {
                lcsc_ids: lcscIds,
                inspect_eda_lib: true,
                include_radar: false,
              });
              for (const r of live.results) {
                map.set(r.lcsc_id, {
                  stock: r.stock,
                  library_type: r.library_type,
                  eda_device_uuid: r.eda_device_uuid,
                });
              }
              return map;
            },
          });
          sendJson(200, result);
          return true;
        }
        if (urlPath === '/api/knowledge/modules/ingest' && req.method === 'POST') {
          const store = getSubcircuitStore();
          if (typeof body.title !== 'string' || !body.blueprint || typeof body.blueprint !== 'object') {
            sendJson(400, { ok: false, error: '缺少 title 或 blueprint' });
            return true;
          }
          let normalizedSourceType: ModuleSourceType = 'local';
          if (body.source_type !== undefined) {
            const rawSrc =
              typeof body.source_type === 'string' ? body.source_type.trim().toLowerCase() : '';
            if (!ALLOWED_MODULE_SOURCE_TYPES.has(rawSrc as ModuleSourceType)) {
              sendJson(400, {
                ok: false,
                error: `非法 source_type: ${String(body.source_type)}，允许值: ${Array.from(ALLOWED_MODULE_SOURCE_TYPES).join(' | ')}`,
              });
              return true;
            }
            normalizedSourceType = rawSrc as ModuleSourceType;
          }
          let requestedTrust: ModuleTrustLevel = 'candidate';
          if (body.trust_level !== undefined) {
            if (
              typeof body.trust_level !== 'string' ||
              !ALLOWED_MODULE_TRUST_LEVELS.has(body.trust_level as ModuleTrustLevel)
            ) {
              sendJson(400, {
                ok: false,
                error: `非法 trust_level: ${String(body.trust_level)}`,
              });
              return true;
            }
            if (body.trust_level === 'verified' || body.trust_level === 'board_proven') {
              sendJson(409, {
                ok: false,
                error:
                  '禁止无验证回执通过 ingest 直接写入 verified / board_proven，请先以 candidate 入库后再调用 POST /api/knowledge/modules/:id/verify 提交 VerificationReceipt',
                code: 'unreceipted_trust_escalation',
                requested_trust_level: body.trust_level,
                required_endpoint: '/api/knowledge/modules/:id/verify',
              });
              return true;
            }
            requestedTrust = body.trust_level as ModuleTrustLevel;
          }
          const saved = store.upsertModule({
            module_id: typeof body.module_id === 'string' ? body.module_id : undefined,
            title: body.title,
            domain: (typeof body.domain === 'string' ? body.domain : 'other') as ModuleDomain,
            summary: typeof body.summary === 'string' ? body.summary : body.title,
            key_tradeoffs: typeof body.key_tradeoffs === 'string' ? body.key_tradeoffs : '',
            input_rails: Array.isArray(body.input_rails) ? body.input_rails.map(String) : [],
            output_rails: Array.isArray(body.output_rails) ? body.output_rails.map(String) : [],
            interfaces: Array.isArray(body.interfaces) ? body.interfaces.map(String) : [],
            blueprint: body.blueprint as Parameters<typeof store.upsertModule>[0]['blueprint'],
            layout_hints: Array.isArray(body.layout_hints)
              ? (body.layout_hints as Parameters<typeof store.upsertModule>[0]['layout_hints'])
              : [],
            trust_level: requestedTrust,
            source_type: normalizedSourceType,
            source_url: typeof body.source_url === 'string' ? body.source_url : '',
            source_author: typeof body.source_author === 'string' ? body.source_author : '',
            source_license: typeof body.source_license === 'string' ? body.source_license : '',
          });
          getPartsMemoryService().embedEntityInBackground({
            entityType: 'module',
            entityId: saved.module.module_id,
            partitionKey: saved.module.domain,
            contentHash: saved.module.content_hash,
            docText: buildModuleDocText(saved.module),
          });
          sendJson(200, { ok: true, ...saved });
          return true;
        }
        if (urlPath === '/api/knowledge/lessons' && req.method === 'GET') {
          const store = getLessonSkillStore();
          const includeStale = reqUrl.searchParams.get('include_stale') === '1';
          const kindParam = reqUrl.searchParams.get('kind')?.trim() || '';
          const stageParam = reqUrl.searchParams.get('stage')?.trim() || '';
          const queryParam = reqUrl.searchParams.get('query')?.trim() || '';
          const kind = kindParam === 'guideline' || kindParam === 'pitfall' ? (kindParam as LessonKind) : undefined;
          if (stageParam && !isValidLessonStage(stageParam)) {
            sendJson(400, {
              ok: false,
              error: `非法 stage 参数: ${stageParam}，允许值: ${Array.from(VALID_LESSON_STAGES).join(' | ')}`,
            });
            return true;
          }
          const stage = stageParam ? (stageParam as LessonStage) : undefined;
          let items = queryParam
            ? store.searchLessons(queryParam, { limit: 100, stage, kind }).map((h) => h.lesson)
            : store.listLessons(includeStale).filter((l) => {
                if (kind && l.kind !== kind) return false;
                if (stage && !l.stages.includes(stage)) return false;
                return true;
              });
          if (!includeStale && queryParam) {
            items = items.filter((l) => !l.stale);
          }
          sendJson(200, { ok: true, total: items.length, lessons: items });
          return true;
        }
        if (
          urlPath.startsWith('/api/knowledge/lessons/') &&
          !['/api/knowledge/lessons/record', '/api/knowledge/lessons/search', '/api/knowledge/lessons/feedback'].includes(
            urlPath,
          )
        ) {
          const lessonId = decodeURIComponent(urlPath.slice('/api/knowledge/lessons/'.length)).trim();
          const store = getLessonSkillStore();
          if (req.method === 'GET') {
            const lesson = store.getLesson(lessonId);
            if (!lesson) {
              sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
              return true;
            }
            sendJson(200, { ok: true, lesson });
            return true;
          }
          if (req.method === 'PATCH') {
            const updated = store.patchLesson(lessonId, {
              ...(body.kind === 'guideline' || body.kind === 'pitfall' ? { kind: body.kind as LessonKind } : {}),
              ...(typeof body.title === 'string' ? { title: body.title } : {}),
              ...(Array.isArray(body.stages) ? { stages: body.stages as LessonStage[] } : {}),
              ...(body.severity === 'blocker' || body.severity === 'caution'
                ? { severity: body.severity as LessonSeverity }
                : {}),
              ...(typeof body.pinned === 'boolean' ? { pinned: body.pinned } : {}),
              ...(typeof body.stale === 'boolean' ? { stale: body.stale } : {}),
              ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
              ...(Array.isArray(body.lcsc_ids) ? { lcsc_ids: body.lcsc_ids.map(String) } : {}),
              ...(Array.isArray(body.mpn_patterns) ? { mpn_patterns: body.mpn_patterns.map(String) } : {}),
              ...(Array.isArray(body.catalog_codes) ? { catalog_codes: body.catalog_codes.map(String) } : {}),
              ...(Array.isArray(body.net_patterns) ? { net_patterns: body.net_patterns.map(String) } : {}),
              ...(typeof body.scenario === 'string' ? { scenario: body.scenario } : {}),
              ...(typeof body.pitfall === 'string' ? { pitfall: body.pitfall } : {}),
              ...(typeof body.remedy === 'string' ? { remedy: body.remedy } : {}),
              ...(typeof body.body === 'string' ? { body: body.body } : {}),
              ...(body.trust_level === 'candidate' ||
              body.trust_level === 'verified' ||
              body.trust_level === 'board_proven'
                ? { trust_level: body.trust_level as LessonTrustLevel }
                : {}),
            });
            if (!updated) {
              sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
              return true;
            }
            getPartsMemoryService().embedEntityInBackground({
              entityType: 'lesson',
              entityId: updated.lesson_id,
              partitionKey: '',
              contentHash: updated.content_hash,
              docText: buildLessonDocText(updated),
            });
            sendJson(200, { ok: true, lesson: updated });
            return true;
          }
          if (req.method === 'DELETE') {
            const deleted = store.deleteLesson(lessonId);
            if (deleted) {
              try {
                getPartsMemoryService().getStore().deleteEntityEmbedding('lesson', lessonId);
              } catch {
                // ignore
              }
            }
            sendJson(deleted ? 200 : 404, {
              ok: deleted,
              ...(deleted ? { deleted: lessonId } : { error: `未找到经验/规范卡片: ${lessonId}` }),
            });
            return true;
          }
        }
        if (urlPath === '/api/knowledge/lessons/record' && req.method === 'POST') {
          const store = getLessonSkillStore();
          const kind: LessonKind = body.kind === 'guideline' ? 'guideline' : 'pitfall';
          if (typeof body.title !== 'string' || !body.title.trim()) {
            sendJson(400, { ok: false, error: '缺少必填字段: title' });
            return true;
          }
          if (kind === 'guideline') {
            const hasContent =
              (typeof body.body === 'string' && body.body.trim().length > 0) ||
              (typeof body.remedy === 'string' && body.remedy.trim().length > 0);
            if (!hasContent) {
              sendJson(400, { ok: false, error: 'guideline 卡片缺少必填字段: body（规范正文）' });
              return true;
            }
          } else if (typeof body.pitfall !== 'string' || typeof body.remedy !== 'string') {
            sendJson(400, { ok: false, error: 'pitfall 卡片缺少必填字段: pitfall / remedy' });
            return true;
          }
          const saved = store.recordLesson({
            lesson_id: typeof body.lesson_id === 'string' ? body.lesson_id : undefined,
            kind,
            title: body.title,
            stages: Array.isArray(body.stages) ? (body.stages as LessonStage[]) : undefined,
            severity: (body.severity === 'blocker' ? 'blocker' : 'caution') as LessonSeverity,
            pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
            tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
            lcsc_ids: Array.isArray(body.lcsc_ids) ? body.lcsc_ids.map(String) : [],
            mpn_patterns: Array.isArray(body.mpn_patterns) ? body.mpn_patterns.map(String) : [],
            catalog_codes: Array.isArray(body.catalog_codes) ? body.catalog_codes.map(String) : [],
            net_patterns: Array.isArray(body.net_patterns) ? body.net_patterns.map(String) : [],
            scenario: typeof body.scenario === 'string' ? body.scenario : body.title,
            pitfall: typeof body.pitfall === 'string' ? body.pitfall : '',
            remedy: typeof body.remedy === 'string' ? body.remedy : '',
            body: typeof body.body === 'string' ? body.body : '',
            trust_level: (typeof body.trust_level === 'string'
              ? body.trust_level
              : kind === 'guideline'
                ? 'verified'
                : 'candidate') as LessonTrustLevel,
          });
          getPartsMemoryService().embedEntityInBackground({
            entityType: 'lesson',
            entityId: saved.lesson_id,
            partitionKey: '',
            contentHash: saved.content_hash,
            docText: buildLessonDocText(saved),
          });
          sendJson(200, { ok: true, lesson: saved });
          return true;
        }
        if (urlPath === '/api/knowledge/lessons/search' && req.method === 'POST') {
          const store = getLessonSkillStore();
          const hasExplicitStage =
            body.stage !== undefined && body.stage !== null && String(body.stage).trim() !== '';
          const hasExplicitStages = body.stages !== undefined;
          if (hasExplicitStage && typeof body.stage !== 'string') {
            sendJson(400, { ok: false, error: 'stage 参数必须为字符串' });
            return true;
          }
          if (hasExplicitStages && !Array.isArray(body.stages)) {
            sendJson(400, { ok: false, error: 'stages 参数必须为字符串数组' });
            return true;
          }
          const stageFilterSet = new Set<LessonStage>();
          const invalidStages: string[] = [];
          let stage: LessonStage | undefined;
          if (hasExplicitStage) {
            const norm = String(body.stage).trim();
            if (isValidLessonStage(norm)) {
              stage = norm;
              stageFilterSet.add(norm);
            } else {
              invalidStages.push(norm);
            }
          }
          let stages: LessonStage[] | undefined;
          if (Array.isArray(body.stages) && body.stages.length > 0) {
            stages = [];
            for (const raw of body.stages) {
              const norm = typeof raw === 'string' ? raw.trim() : String(raw ?? '').trim();
              if (norm && isValidLessonStage(norm)) {
                stages.push(norm);
                stageFilterSet.add(norm);
              } else {
                invalidStages.push(norm || '(empty)');
              }
            }
          }
          if (
            invalidStages.length > 0 ||
            ((hasExplicitStage || (Array.isArray(body.stages) && body.stages.length > 0)) &&
              stageFilterSet.size === 0)
          ) {
            sendJson(400, {
              ok: false,
              error: `非法 stage/stages 参数: ${invalidStages.join(', ') || '(empty)'}，允许值: ${Array.from(VALID_LESSON_STAGES).join(' | ')}`,
              invalid_stages: invalidStages,
            });
            return true;
          }
          const kind =
            body.kind === 'guideline' || body.kind === 'pitfall' ? (body.kind as LessonKind) : undefined;
          const LESSON_TRUST_RANK: Record<LessonTrustLevel, number> = {
            candidate: 1,
            verified: 2,
            board_proven: 3,
          };
          const minTrust =
            body.min_trust === 'candidate' ||
            body.min_trust === 'verified' ||
            body.min_trust === 'board_proven'
              ? (body.min_trust as LessonTrustLevel)
              : undefined;
          const injectableOnly = body.injectable_only === true;

          const lessonId = typeof body.lesson_id === 'string' ? body.lesson_id.trim() : '';
          if (lessonId) {
            const found = store.getLesson(lessonId);
            if (!found) {
              sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
              return true;
            }
            const nonInjectableReasons: string[] = [];
            if (found.stale) nonInjectableReasons.push('stale');
            if (stageFilterSet.size > 0 && !found.stages.some((s) => stageFilterSet.has(s))) {
              nonInjectableReasons.push('stage_mismatch');
            }
            if (kind && found.kind !== kind) nonInjectableReasons.push('kind_mismatch');
            if (minTrust && LESSON_TRUST_RANK[found.trust_level] < LESSON_TRUST_RANK[minTrust]) {
              nonInjectableReasons.push('below_min_trust');
            }
            const isInjectable = nonInjectableReasons.length === 0;
            // Wave-4C S2 (Reflexion audit): read-only lookup MUST NOT inflate adopted_count
            if (injectableOnly) {
              if (!isInjectable) {
                sendJson(200, {
                  ok: true,
                  lookup_mode: 'injectable_filter',
                  total: 0,
                  lessons: [],
                  filtered_out: {
                    lesson_id: found.lesson_id,
                    stale: found.stale,
                    reasons: nonInjectableReasons,
                  },
                });
                return true;
              }
              sendJson(200, {
                ok: true,
                lookup_mode: 'injectable_filter',
                total: 1,
                lessons: [{ ...found, score: 1, injectable: true }],
              });
              return true;
            }
            sendJson(200, {
              ok: true,
              lookup_mode: 'detail',
              total: 1,
              lessons: [
                {
                  ...found,
                  score: 1,
                  injectable: isInjectable,
                  ...(nonInjectableReasons.length ? { non_injectable_reasons: nonInjectableReasons } : {}),
                },
              ],
            });
            return true;
          }
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const limit =
            typeof body.limit === 'number' && Number.isFinite(body.limit)
              ? Math.max(1, Math.min(15, Math.floor(body.limit)))
              : 5;
          const includeBody = body.include_body !== false;
          const matchesTrust = (l: { trust_level: LessonTrustLevel }) =>
            !minTrust || LESSON_TRUST_RANK[l.trust_level] >= LESSON_TRUST_RANK[minTrust];

          const ftsHits = store
            .searchLessons(query, {
              limit: Math.max(limit * 3, 15),
              stage,
              ...(stages && stages.length > 0 ? { stages } : {}),
              kind,
            })
            .filter((h) => !h.lesson.stale && matchesTrust(h.lesson));
          let finalHits: Array<{
            lesson: ReturnType<typeof store.listLessons>[number];
            score: number;
            match_sources?: string[];
            rerank_score?: number;
          }> = ftsHits.slice(0, limit);
          let reranked = false;
          let degradedReason: string[] | undefined;

          if (query) {
            const exact = store.getLesson(query);
            const matchesStage = (l: { stages: LessonStage[] }) =>
              stageFilterSet.size === 0 || l.stages.some((s) => stageFilterSet.has(s));
            if (exact && !exact.stale && matchesStage(exact) && (!kind || exact.kind === kind) && matchesTrust(exact)) {
              finalHits = [{ lesson: exact, score: 1, match_sources: ['exact_id'] }];
            } else {
              const filteredCorpus = store.listLessons(false).filter((l) => {
                if (!matchesStage(l)) return false;
                if (kind && l.kind !== kind) return false;
                if (!matchesTrust(l)) return false;
                return true;
              });
              const hybrid = await getPartsMemoryService().hybridRankEntities({
                entityType: 'lesson',
                query,
                corpus: filteredCorpus.map((l) => ({
                  id: l.lesson_id,
                  partitionKey: '',
                  contentHash: l.content_hash,
                  docText: buildLessonDocText(l),
                  item: l,
                })),
                ftsHits: ftsHits.map((h) => ({ id: h.lesson.lesson_id, score: h.score })),
                limit,
              });
              reranked = hybrid.reranked;
              degradedReason = hybrid.degraded_reason;
              finalHits = hybrid.results.map((r) => ({
                lesson: r.item,
                score: r.score,
                match_sources: r.sources,
                ...(r.rerank_score !== undefined ? { rerank_score: r.rerank_score } : {}),
              }));
            }
          }

          // Optional cross-project high-frequency recurring pitfalls radar (Apache-2.0 Top-1500)
          const recurringPitfalls =
            query && body.include_recurring_pitfalls !== false && kind !== 'guideline'
              ? (() => {
                  const kinds: string[] = [];
                  if (stageFilterSet.size > 0) {
                    if (stageFilterSet.has('pcb')) kinds.push('pcb_defect', 'review_pitfall');
                    if (stageFilterSet.has('script') || stageFilterSet.has('audit') || stageFilterSet.has('validate')) {
                      kinds.push('sch_defect', 'review_pitfall');
                    }
                  }
                  const pRes = searchRecurringPitfalls(query, {
                    ...(kinds.length > 0 ? { kinds: Array.from(new Set(kinds)) } : {}),
                    limit: 3,
                  });
                  return pRes.hits.length > 0 ? pRes.hits : undefined;
                })()
              : undefined;

          // Wave-4C S2 (Reflexion audit): search results are read-only retrieval, NEVER auto-counted as adopted!
          sendJson(200, {
            ok: true,
            lookup_mode: 'injectable_search',
            total: finalHits.length,
            limit,
            reranked,
            ...(degradedReason ? { degraded_reason: degradedReason } : {}),
            ...(recurringPitfalls ? { recurring_pitfalls: recurringPitfalls } : {}),
            lessons: finalHits.map((h) => ({
              lesson_id: h.lesson.lesson_id,
              kind: h.lesson.kind,
              title: h.lesson.title,
              stages: h.lesson.stages,
              severity: h.lesson.severity,
              pinned: h.lesson.pinned,
              tags: h.lesson.tags,
              trust_level: h.lesson.trust_level,
              injectable: true,
              scenario: h.lesson.scenario,
              ...(h.lesson.kind === 'guideline'
                ? includeBody
                  ? { body: h.lesson.body }
                  : { body_preview: h.lesson.body.slice(0, 240) }
                : { pitfall: h.lesson.pitfall, remedy: h.lesson.remedy }),
              score: h.score,
              ...(h.match_sources ? { match_sources: h.match_sources } : {}),
              ...(h.rerank_score !== undefined ? { rerank_score: h.rerank_score } : {}),
            })),
          });
          return true;
        }
        if (urlPath === '/api/knowledge/lessons/feedback' && req.method === 'POST') {
          if (
            !enforceAgentRbac({
              allowedRoles: ['pcb_review', 'audit', 'orchestrator', 'general'],
              body,
            }).ok
          ) {
            return true;
          }
          const store = getLessonSkillStore();
          const lessonId = typeof body.lesson_id === 'string' ? body.lesson_id.trim() : '';
          const kind = body.kind === 'adopted' || body.kind === 'injected' ? body.kind : '';
          if (!lessonId || !kind) {
            sendJson(400, { ok: false, error: '缺少必填字段: lesson_id 或 kind (injected|adopted)' });
            return true;
          }
          const found = store.getLesson(lessonId);
          if (!found) {
            sendJson(404, { ok: false, error: `未找到经验/规范卡片: ${lessonId}` });
            return true;
          }
          const res = store.recordFeedback(lessonId, kind);
          sendJson(200, { ok: true, lesson_id: lessonId, kind, stale: res.stale });
          return true;
        }
        if (urlPath === '/api/knowledge/dispatch-recall' && req.method === 'POST') {
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          const rawStage = typeof body.stage === 'string' ? body.stage.trim() : '';
          if (body.stage !== undefined && body.stage !== null && rawStage !== '' && !isValidLessonStage(rawStage)) {
            sendJson(400, {
              ok: false,
              error: `非法 stage 参数: ${String(body.stage)}，允许值: ${Array.from(VALID_LESSON_STAGES).join(' | ')}`,
            });
            return true;
          }
          const stage = rawStage ? (rawStage as LessonStage) : undefined;
          // Reranker 生效时默认 0.55 高置信防噪音闸；Reranker 禁用/降级时兜底 0.45
          const rerankMin = typeof body.min_score === 'number' ? body.min_score : 0.55;
          const fallbackMin = typeof body.fallback_min_score === 'number' ? body.fallback_min_score : 0.45;
          if (!query) {
            sendJson(200, { ok: true, modules: [], lessons: [] });
            return true;
          }
          const memService = getPartsMemoryService();
          const lessonStore = getLessonSkillStore();
          const shouldRecallModules = !stage || stage === 'selection';

          let partHits: Array<{
            lcsc_id: string;
            mpn: string;
            brand: string;
            pkg: string;
            library_type: string;
            trust_level: string;
            summary: string;
            notes: string;
            score: number;
            sources: string[];
          }> = [];
          if (shouldRecallModules) {
            try {
              const pRecall = await memService.recallVerifiedPartsForDispatch(query, {
                limit: 3,
                rerankThreshold: rerankMin,
                fallbackMinScore: fallbackMin,
              });
              partHits = pRecall.results;
            } catch {
              // 库 1 私有记忆召回失败不影响派发
            }
          }

          let modHits: Array<{
            module: ReturnType<ReturnType<typeof getSubcircuitStore>['listModules']>[number];
            score: number;
            sources?: string[];
          }> = [];
          if (shouldRecallModules) {
            const subStore = getSubcircuitStore();
            const modCorpus = subStore.listModules({ limit: 150 });
            if (modCorpus.length > 0) {
              const modFts = subStore.searchModules({ query, limit: 12 });
              const modHybrid = await memService.hybridRankEntities({
                entityType: 'module',
                query,
                corpus: modCorpus.map((m) => ({
                  id: m.module_id,
                  partitionKey: m.domain,
                  contentHash: m.content_hash,
                  docText: buildModuleDocText(m),
                  item: m,
                })),
                ftsHits: modFts.map((h) => ({ id: h.module.module_id, score: h.score })),
                limit: 2,
                rerankThreshold: rerankMin,
                fallbackMinScore: fallbackMin,
              });
              modHits = modHybrid.results.map((r) => ({ module: r.item, score: r.score, sources: r.sources }));
            }
          }

          const lessonCorpus = lessonStore
            .listLessons(false)
            .filter((l) => !stage || l.stages.includes(stage));
          const lessonFts = lessonStore.searchLessons(query, { limit: 12, stage });
          const lessonHybrid = await memService.hybridRankEntities({
            entityType: 'lesson',
            query,
            corpus: lessonCorpus.map((l) => ({
              id: l.lesson_id,
              partitionKey: '',
              contentHash: l.content_hash,
              docText: buildLessonDocText(l),
              item: l,
            })),
            ftsHits: lessonFts.map((h) => ({ id: h.lesson.lesson_id, score: h.score })),
            limit: 4,
            rerankThreshold: rerankMin,
            fallbackMinScore: fallbackMin,
          });
          const lessonHits = lessonHybrid.results.map((r) => ({
            lesson: r.item,
            score: r.score,
            sources: r.sources,
          }));
          for (const lh of lessonHits) {
            lessonStore.recordFeedback(lh.lesson.lesson_id, 'injected');
          }
          sendJson(200, {
            ok: true,
            reranked: lessonHybrid.reranked,
            ...(lessonHybrid.degraded_reason ? { degraded_reason: lessonHybrid.degraded_reason } : {}),
            parts: partHits,
            modules: modHits.map((h) => ({
              module_id: h.module.module_id,
              title: h.module.title,
              domain: h.module.domain,
              trust_level: h.module.trust_level,
              summary: h.module.summary,
              key_tradeoffs: h.module.key_tradeoffs,
              score: h.score,
              ...(h.sources ? { match_sources: h.sources } : {}),
            })),
            lessons: lessonHits.map((h) => ({
              lesson_id: h.lesson.lesson_id,
              kind: h.lesson.kind,
              title: h.lesson.title,
              severity: h.lesson.severity,
              scenario: h.lesson.scenario,
              pitfall: h.lesson.pitfall,
              remedy: h.lesson.remedy,
              body: h.lesson.body,
              score: h.score,
              ...(h.sources ? { match_sources: h.sources } : {}),
            })),
          });
          return true;
        }
        sendJson(404, { ok: false, error: `Unknown knowledge endpoint: ${urlPath}` });
      } catch (err) {
        const status =
          err instanceof InvalidJsonBodyError || err instanceof SyntaxError || err instanceof RangeError
            ? 400
            : 500;
        sendJson(status, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
  return false;
}
