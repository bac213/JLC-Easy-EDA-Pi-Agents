// Extracted from src/server.ts
import type { ServerContext, RequestContext } from '../types.js';
import { analyzeImageWithVision, ocrDatasheetPages, testOcrConnection, testVisionConnection } from '../../tools/ocrVisionService.js';
import { fetchDatasheet, registerPartPitfallMatcher, searchParts } from '../../tools/partsService.js';
import { unifiedWebSearch } from '../../tools/searchProvider.js';
import { getPartsMemoryService } from '../../tools/partsMemoryService.js';
import { getLcscCatalogStore, type CatalogParamFilter, type CatalogQueryScope } from '../../tools/lcscCatalogStore.js';
import { parseQuantity, resolveCanonicalKey, resolveCatalogPrefixes } from '../../tools/lcscParamParser.js';
import { getLessonSkillStore } from '../../tools/lessonSkillStore.js';

export async function handlePartsSearchRoutes(
  serverCtx: ServerContext,
  reqCtx: RequestContext,
): Promise<boolean> {
  const { options, bridge } = serverCtx;
  const { req, urlPath, readJsonBody, sendJson } = reqCtx;

    if (urlPath === '/api/parts/search' && req.method === 'POST') {
      try {
        // 确保经验 Skill 硬锚点挂载已注册（幂等，< 0.5ms 内存匹配）
        registerPartPitfallMatcher((parts) => getLessonSkillStore().matchParts(parts));
        const body = await readJsonBody();
        const result = await searchParts(bridge, {
          query: typeof body.query === 'string' ? body.query : undefined,
          lcsc_ids: Array.isArray(body.lcsc_ids) ? body.lcsc_ids.map(String) : undefined,
          package: typeof body.package === 'string' ? body.package : undefined,
          basic_only: body.basic_only === true,
          in_stock_only: body.in_stock_only === true,
          limit: typeof body.limit === 'number' ? body.limit : 6,
          ...(typeof body.inspect_eda_lib === 'boolean' ? { inspect_eda_lib: body.inspect_eda_lib } : {}),
          ...(typeof body.include_radar === 'boolean' ? { include_radar: body.include_radar } : {}),
          ...(typeof body.radar_limit === 'number' ? { radar_limit: body.radar_limit } : {}),
        });
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/parts/query' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const catalog = getLcscCatalogStore();
        const memory = getPartsMemoryService();
        const lessons = getLessonSkillStore();

        const rawFilters = Array.isArray(body.filters) ? (body.filters as Array<Record<string, unknown>>) : [];
        const filters: CatalogParamFilter[] = rawFilters
          .filter((f) => f && typeof f.param === 'string' && typeof f.op === 'string' && f.value !== undefined)
          .map((f) => ({
            param: String(f.param),
            op: String(f.op) as CatalogParamFilter['op'],
            value: typeof f.value === 'number' ? f.value : String(f.value),
          }));

        const ALLOWED_SCOPES = new Set<CatalogQueryScope>([
          'all',
          'private',
          'pinned',
          'verified',
          'candidate',
          'blacklisted',
        ]);
        const rawScope = typeof body.scope === 'string' ? body.scope.trim().toLowerCase() : 'all';
        const scope: CatalogQueryScope = ALLOWED_SCOPES.has(rawScope as CatalogQueryScope)
          ? (rawScope as CatalogQueryScope)
          : 'all';
        const excludeBlacklisted = body.exclude_blacklisted === true;

        const queryLimit = typeof body.limit === 'number' ? body.limit : 10;
        const qRes = catalog.queryCatalog({
          scope,
          exclude_blacklisted: excludeBlacklisted,
          catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
          series_id: typeof body.series_id === 'string' ? body.series_id : undefined,
          query: typeof body.query === 'string' ? body.query : undefined,
          package: typeof body.package === 'string' ? body.package : undefined,
          basic_only: body.basic_only === true,
          in_stock_only: body.in_stock_only === true,
          filters,
          sort_by: typeof body.sort_by === 'string' ? body.sort_by : undefined,
          sort_dir: body.sort_dir === 'asc' || body.sort_dir === 'desc' ? body.sort_dir : undefined,
          dedupe_series: body.dedupe_series !== false,
          limit: queryLimit,
        });

        // 当用户传了语义/型号 query 且词法命中不足时，融合全库预存向量（仅在 scope='all' 下启用，严格锁品类、0 模型 vec-to-vec <1ms + 自由文本向量）
        // 规则：精确 C 编号、显式 series_id 家族筛选、硬数值 filter 或私有 scope 下不做公有向量补塞，避免噪音干扰
        const rawQueryStr = typeof body.query === 'string' ? body.query.trim() : '';
        const isExactLcscQuery = /^C\d{3,}$/i.test(rawQueryStr);
        const explicitSeriesFilter = typeof body.series_id === 'string' && body.series_id.trim().length > 0;
        const vectorFusionByLcsc = new Map<string, { score: number; mode?: string }>();
        // 复用首轮在本地 SQL 零命中时已算好的种子向量结果，避免兜底水合阶段对同一 query 重复跑第二遍 ONNX/向量扫描
        let cachedEmptySqlVecRefs:
          | Awaited<ReturnType<typeof memory.searchVectorSeriesRefs>>
          | undefined;
        if (
          scope === 'all' &&
          rawQueryStr &&
          !isExactLcscQuery &&
          !explicitSeriesFilter &&
          qRes.results.length < queryLimit &&
          filters.length === 0
        ) {
          try {
            const hadZeroLocalSqlHits = qRes.results.length === 0;
            const catPrefixes = resolveCatalogPrefixes(typeof body.catalog === 'string' ? body.catalog : undefined);
            const distinctLexCats = Array.from(
              new Set(qRes.results.map((r) => r.catalog_code).filter(Boolean)),
            );
            const hasNaturalLanguage = /[\u4e00-\u9fa5]|\s/.test(rawQueryStr);
            const singleLexCat = distinctLexCats.length === 1 ? distinctLexCats[0] : undefined;
            const targetCatCode =
              catPrefixes.length === 1 && catPrefixes[0].length >= 6
                ? catPrefixes[0]
                : singleLexCat;

            // 短纯型号串若跨多品类命中（如搜 "9013" 同时出 LDO + BJT），不跑无分区自由向量，避免跨品类噪音
            const shouldFuseVectors =
              hadZeroLocalSqlHits ||
              Boolean(targetCatCode) ||
              catPrefixes.length > 0 ||
              hasNaturalLanguage;

            if (shouldFuseVectors) {
              const primaryAnchor =
                singleLexCat && qRes.results.length > 0 ? qRes.results[0] : undefined;
              const guessedAnchorMpn =
                !primaryAnchor && /^[A-Z0-9_-]{3,24}$/i.test(rawQueryStr) ? rawQueryStr : undefined;
              const vecRefs = await memory.searchVectorSeriesRefs({
                query: rawQueryStr,
                catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
                catalogCode: targetCatCode,
                ...(primaryAnchor
                  ? {
                      anchorSeriesId: primaryAnchor.series_id,
                      anchorLcscId: primaryAnchor.lcsc_id,
                      anchorMpn: primaryAnchor.model,
                      excludeSeriesId: primaryAnchor.series_id,
                    }
                  : guessedAnchorMpn
                    ? { anchorMpn: guessedAnchorMpn }
                    : {}),
                limit: Math.min(12, Math.max(6, queryLimit - qRes.results.length)),
              });
              if (hadZeroLocalSqlHits) {
                cachedEmptySqlVecRefs = vecRefs;
              }

              const seenIds = new Set(qRes.results.map((r) => r.lcsc_id));
              const seenSeries = new Set(qRes.results.map((r) => r.series_id).filter(Boolean));
              const pkgNeedle = typeof body.package === 'string' ? body.package.trim().toLowerCase() : '';
              const maxAppend =
                qRes.results.length === 0
                  ? queryLimit
                  : Math.min(6, queryLimit - qRes.results.length);
              let appended = 0;

              for (const hit of vecRefs) {
                if (appended >= maxAppend || qRes.results.length >= queryLimit) break;
                if (seenSeries.has(hit.series_id)) continue;
                // 有词法精确命中时提高阈值，确保只融合高置信度同族/跨厂平替（如 TPRT9013 → RT9013 0.94）
                const minScore =
                  qRes.results.length === 0
                    ? 0.45
                    : hit.mode === 'vec_to_vec'
                      ? 0.82
                      : 0.65;
                if (hit.score < minScore) continue;

                // 从该系列下挑最符合封装/库别/库存过滤条件的代表料（不因默认 rep 封装不同而漏掉整族）
                const seriesMembers = catalog.getSeriesMembers(hit.series_id, undefined, 12);
                const candidates =
                  seriesMembers.length > 0
                    ? seriesMembers
                    : [catalog.getPart(hit.rep_lcsc_id)].filter((x): x is NonNullable<typeof x> => Boolean(x));
                const picked = candidates.find((rep) => {
                  if (seenIds.has(rep.lcsc_id)) return false;
                  if (excludeBlacklisted && rep.blacklisted) return false;
                  if (targetCatCode && rep.catalog_code !== targetCatCode) return false;
                  if (pkgNeedle && !rep.package.toLowerCase().includes(pkgNeedle)) return false;
                  if (body.basic_only === true && rep.library_type !== 'basic' && rep.library_type !== 'preferred') {
                    return false;
                  }
                  if (body.in_stock_only === true && rep.stock <= 0) return false;
                  return true;
                });
                if (!picked) continue;
                seenIds.add(picked.lcsc_id);
                seenSeries.add(hit.series_id);
                qRes.results.push(picked);
                vectorFusionByLcsc.set(picked.lcsc_id, { score: hit.score, mode: hit.mode });
                appended += 1;
              }
            }
          } catch {
            // 语义补召回降级静默忽略
          }
        }

        // 叠加私有 parts_memory 验证态、手册留档结论与经验硬锚点
        const memStore = memory.getStore();
        const warnings = lessons.matchParts(
          qRes.results.map((r) => ({ lcsc_id: r.lcsc_id, mpn: r.model, catalog_code: r.catalog_code })),
        );
        const warnById = new Map<string, string[]>();
        for (const w of warnings) {
          const arr = warnById.get(w.lcsc_id) ?? [];
          arr.push(`[${w.severity}] ${w.title}: ${w.summary}`);
          warnById.set(w.lcsc_id, arr);
        }

        const results = qRes.results.map((r) => {
          const facts = memStore.listDatasheetFacts(r.lcsc_id);
          const paramsObj: Record<string, string> = { ...r.private_params };
          for (const a of r.attrs) {
            paramsObj[a.paramName] = paramsObj[a.paramName]
              ? `${paramsObj[a.paramName]}；${a.valueText}`
              : a.valueText;
          }
          const warnList = warnById.get(r.lcsc_id);
          const vecFusion = vectorFusionByLcsc.get(r.lcsc_id);
          const isPrivate = r.trust_level !== 'catalog' || r.blacklisted;
          const summaryText = r.description
            ? r.description.slice(0, 200)
            : r.private_summary || undefined;
          return {
            lcsc_id: r.lcsc_id,
            mpn: r.model,
            brand: r.brand,
            series_id: r.series_id,
            catalog_code: r.catalog_code,
            catalog_name: r.catalog_name,
            package: r.package,
            library_type: r.library_type,
            stock: r.stock,
            ...(r.unit_price !== null ? { unit_price: r.unit_price } : {}),
            ...(summaryText ? { summary: summaryText } : {}),
            ...(r.description ? { description: r.description } : {}),
            ...(r.value ? { value: r.value } : {}),
            ...(r.datasheet_url ? { datasheet_url: r.datasheet_url } : {}),
            params: paramsObj,
            ...(vecFusion
              ? { match_source: 'vector_fusion' as const, vector_score: vecFusion.score }
              : {}),
            trust_level: r.trust_level,
            blacklisted: r.blacklisted,
            tags: r.tags,
            notes: r.notes,
            private_summary: r.private_summary,
            pins: r.pins,
            projects: r.projects,
            use_count: r.use_count,
            eda_device_uuid: r.eda_device_uuid,
            datasheet_path: r.datasheet_path,
            last_used_at: r.last_used_at,
            created_at: r.created_at,
            updated_at: r.updated_at,
            ...(isPrivate
              ? {
                  memory_overlay: {
                    trust_level: r.trust_level,
                    blacklisted: r.blacklisted,
                    ...(r.notes ? { notes: r.notes } : {}),
                    ...(r.eda_device_uuid ? { eda_device_uuid: r.eda_device_uuid } : {}),
                    use_count: r.use_count,
                  },
                }
              : {}),
            ...(facts.length > 0 ? { datasheet_facts: facts.slice(0, 6) } : {}),
            ...(warnList && warnList.length > 0 ? { pitfall_warning: warnList.join(' | ') } : {}),
          };
        });

        // 无本地 SQL 参数库兜底（仅 scope === 'all' 时启用，私有视图为空绝不越权拉公有商城）：
        // 1) 先查轻量化种子向量库（支持 Lite 免模型 + Standard + Pro 自定义空间）：
        //    前 4 位并发拉取最新实时库存/价格/参数（+ Write-Through），第 5 位起仅出型号与 C 编号（若本地 SQL 恰好存在则附本地参数）！
        // 2) 若种子向量无命中（如零 SQL 查精确阻容 E96 数值 4.99k 0402），直接拼关键词走 pro.lceda.cn 实时查前 4 位 + 后排精简！
        const liveFilterHints = filters
          .map((f) => String(f.value ?? '').trim())
          .filter(Boolean)
          .slice(0, 3)
          .join(' ');
        const liveSeedQuery = [
          rawQueryStr,
          liveFilterHints,
          typeof body.package === 'string' ? body.package.trim() : '',
          !rawQueryStr && typeof body.catalog === 'string' ? body.catalog.trim() : '',
        ]
          .filter(Boolean)
          .join(' ')
          .trim();
        if (scope === 'all' && results.length === 0 && liveSeedQuery) {
          const MAX_LIVE_HYDRATE = 4;
          const hasExactPassiveValueFilter = filters.some((f) => {
            const k = resolveCanonicalKey(f.param, f.param);
            return k === 'resistance' || k === 'capacitance' || k === 'inductance';
          });
          try {
            const vecRefs = hasExactPassiveValueFilter
              ? []
              : cachedEmptySqlVecRefs !== undefined
                ? cachedEmptySqlVecRefs
                : await memory.searchVectorSeriesRefs({
                    query: rawQueryStr || liveSeedQuery,
                    catalog: typeof body.catalog === 'string' ? body.catalog : undefined,
                    anchorMpn: rawQueryStr && /^[A-Z0-9_-]{3,24}$/i.test(rawQueryStr) ? rawQueryStr : undefined,
                    limit: Math.min(Math.max(queryLimit, 6), 12),
                  });
            if (vecRefs.length > 0) {
              const headRefs = vecRefs.slice(0, MAX_LIVE_HYDRATE);
              const tailRefs = vecRefs.slice(MAX_LIVE_HYDRATE);
              const live = await searchParts(bridge, {
                lcsc_ids: headRefs.map((r) => r.rep_lcsc_id),
                inspect_eda_lib: false,
                include_radar: false,
              });
              const liveByC = new Map(live.results.map((item) => [item.lcsc_id, item]));
              const hydratedHead = headRefs.map((ref) => {
                const item = liveByC.get(ref.rep_lcsc_id);
                if (item) {
                  return {
                    lcsc_id: item.lcsc_id,
                    mpn: item.mpn || ref.display_name || item.lcsc_id,
                    brand: item.brand,
                    series_id: ref.series_id,
                    catalog_code: item.catalog_code || ref.catalog_code || '',
                    catalog_name: item.catalog_name || ref.catalog_name || '',
                    package: item.package,
                    library_type: item.library_type,
                    stock: item.stock ?? 0,
                    price: item.price,
                    hydrated: true,
                    ...(item.eda_device_uuid ? { eda_device_uuid: item.eda_device_uuid } : {}),
                    ...(item.summary ? { summary: item.summary } : {}),
                    params: item.params,
                    ...(item.datasheet_facts ? { datasheet_facts: item.datasheet_facts } : {}),
                    ...(item.pitfall_warning ? { pitfall_warning: item.pitfall_warning } : {}),
                  };
                }
                return {
                  lcsc_id: ref.rep_lcsc_id,
                  mpn: ref.display_name || ref.rep_lcsc_id,
                  series_id: ref.series_id,
                  catalog_code: ref.catalog_code,
                  catalog_name: ref.catalog_name,
                  hydrated: false,
                };
              });
              const lightweightTail = tailRefs.map((ref) => {
                const localPart = catalog.getPart(ref.rep_lcsc_id);
                if (localPart) {
                  const paramsObj: Record<string, string> = {};
                  for (const a of localPart.attrs.slice(0, 8)) {
                    if (!paramsObj[a.paramName]) paramsObj[a.paramName] = a.valueText;
                  }
                  return {
                    lcsc_id: localPart.lcsc_id,
                    mpn: localPart.model || ref.display_name,
                    brand: localPart.brand,
                    series_id: ref.series_id,
                    catalog_code: localPart.catalog_code || ref.catalog_code,
                    catalog_name: localPart.catalog_name || ref.catalog_name,
                    package: localPart.package,
                    library_type: localPart.library_type,
                    stock: localPart.stock,
                    ...(localPart.unit_price !== null ? { unit_price: localPart.unit_price } : {}),
                    hydrated: false,
                    params: paramsObj,
                  };
                }
                return {
                  lcsc_id: ref.rep_lcsc_id,
                  mpn: ref.display_name,
                  series_id: ref.series_id,
                  catalog_code: ref.catalog_code,
                  catalog_name: ref.catalog_name,
                  hydrated: false,
                };
              });
              const combined = [...hydratedHead, ...lightweightTail];
              sendJson(200, {
                ok: true,
                source: 'vector_seed_live_hydration',
                total_matched: combined.length,
                hydrated_count: hydratedHead.filter((x) => x.hydrated).length,
                unknown_counts: {},
                results: combined,
                note: `本地离线 SQL 未命中：已通过种子向量召回 ${combined.length} 个系列（前 ${MAX_LIVE_HYDRATE} 位已抓实时库存与价格并 Write-Through，后续仅返名称与 C 编号以节省延迟）。`,
              });
              return true;
            }

            // 种子向量未命中（例如零 SQL 下精确查 4.99k 0402 / 100nF 50V X7R 等无源阻容值）：直查 pro.lceda.cn
            const liveDirect = await searchParts(bridge, {
              query: liveSeedQuery,
              package: typeof body.package === 'string' ? body.package : undefined,
              basic_only: body.basic_only === true,
              in_stock_only: body.in_stock_only === true,
              limit: Math.min(Math.max(queryLimit, 4), 10),
              inspect_eda_lib: false,
              include_radar: false,
            });
            if (liveDirect.results.length > 0) {
              const items = liveDirect.results.map((item, idx) => {
                if (idx < MAX_LIVE_HYDRATE) {
                  return {
                    lcsc_id: item.lcsc_id,
                    mpn: item.mpn,
                    brand: item.brand,
                    catalog_code: item.catalog_code ?? '',
                    catalog_name: item.catalog_name ?? '',
                    package: item.package,
                    library_type: item.library_type,
                    stock: item.stock ?? 0,
                    price: item.price,
                    hydrated: true,
                    ...(item.eda_device_uuid ? { eda_device_uuid: item.eda_device_uuid } : {}),
                    ...(item.summary ? { summary: item.summary } : {}),
                    params: item.params,
                  };
                }
                return {
                  lcsc_id: item.lcsc_id,
                  mpn: item.mpn,
                  catalog_code: item.catalog_code ?? '',
                  catalog_name: item.catalog_name ?? '',
                  package: item.package,
                  hydrated: false,
                };
              });
              sendJson(200, {
                ok: true,
                source: 'pro_lceda_live_fallback',
                total_matched: items.length,
                hydrated_count: Math.min(items.length, MAX_LIVE_HYDRATE),
                unknown_counts: {},
                results: items,
                note: `本地离线 SQL 未命中：已实时直查官方商城（前 ${MAX_LIVE_HYDRATE} 位附完整实时参数与库存价格，后续精简为名称与 C 编号）。`,
              });
              return true;
            }
          } catch {
            // 实时兜底异常时返回常规空结果
          }
        }

        let related_radar;
        const anchorId =
          typeof body.anchor_lcsc_id === 'string' && body.anchor_lcsc_id.trim()
            ? body.anchor_lcsc_id.trim()
            : results[0]?.lcsc_id;
        if (body.include_radar !== false && anchorId) {
          const anchorPart = catalog.getPart(anchorId);
          if (anchorPart) {
            const radarLimitVal = typeof body.radar_limit === 'number' ? body.radar_limit : 6;
            let semanticSeriesHits:
              | Array<{ series_id: string; score: number; mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank' }>
              | undefined;
            try {
              const seedQuery = [
                anchorPart.catalog_name,
                anchorPart.model,
                anchorPart.description,
                anchorPart.feature_bullets.slice(0, 3).join(' '),
              ]
                .filter(Boolean)
                .join(' ')
                .slice(0, 240);
              semanticSeriesHits = await memory.recallRadarSemanticSeries({
                catalogCode: anchorPart.catalog_code,
                catalogName: anchorPart.catalog_name,
                anchorSeriesId: anchorPart.series_id,
                anchorLcscId: anchorPart.lcsc_id,
                anchorMpn: anchorPart.model,
                seedQuery,
                limit: Math.max(12, radarLimitVal * 2),
              });
            } catch {
              // fallback to structural + FTS radar
            }
            related_radar = catalog.getRelatedRadar(anchorPart, {
              limit: radarLimitVal,
              ...(semanticSeriesHits && semanticSeriesHits.length > 0 ? { semanticSeriesHits } : {}),
            });
          }
        }

        sendJson(200, {
          ok: true,
          total_matched: Math.max(qRes.total_matched, results.length),
          unknown_counts: qRes.unknown_counts,
          results,
          ...(related_radar && related_radar.length > 0 ? { related_radar } : {}),
          stats: catalog.getStats(),
        });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/parts/radar' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const lcscId = typeof body.lcsc_id === 'string' ? body.lcsc_id.trim() : '';
        const catalog = getLcscCatalogStore();
        const anchor = lcscId ? catalog.getPart(lcscId) : null;
        if (!anchor) {
          // 无本地 SQL 参数库时：现场拉取该料并走纯向量系列召回 + 实时现货雷达
          if (lcscId) {
            const live = await searchParts(bridge, {
              lcsc_ids: [lcscId],
              inspect_eda_lib: false,
              include_radar: true,
              radar_limit: typeof body.limit === 'number' ? body.limit : 6,
            });
            const first = live.results[0];
            sendJson(200, {
              ok: true,
              found: Boolean(first),
              source: 'vector_seed_live_hydration',
              ...(first
                ? {
                    anchor: {
                      lcsc_id: first.lcsc_id,
                      mpn: first.mpn,
                      catalog_code: first.catalog_code ?? '',
                      catalog_name: first.catalog_name ?? '',
                      package: first.package,
                    },
                  }
                : {}),
              related_radar: live.related_radar ?? [],
            });
            return true;
          }
          sendJson(200, { ok: true, found: false, related_radar: [] });
          return true;
        }
        // 库 2 全品类预存向量召回（按 catalog_code 强分区隔离，优先 0 模型 vec-to-vec <1ms，兼容 Lite/Standard/Pro）
        const radarLimitVal = typeof body.limit === 'number' ? body.limit : 6;
        let semanticSeriesHits:
          | Array<{ series_id: string; score: number; mode?: 'vec_to_vec' | 'text_vec' | 'lite_rerank' }>
          | undefined;
        try {
          const seedQuery = [
            anchor.catalog_name,
            anchor.model,
            anchor.description,
            anchor.feature_bullets.slice(0, 3).join(' '),
          ]
            .filter(Boolean)
            .join(' ')
            .slice(0, 260);
          semanticSeriesHits = await getPartsMemoryService().recallRadarSemanticSeries({
            catalogCode: anchor.catalog_code,
            catalogName: anchor.catalog_name,
            anchorSeriesId: anchor.series_id,
            anchorLcscId: anchor.lcsc_id,
            anchorMpn: anchor.model,
            seedQuery,
            limit: Math.max(12, radarLimitVal * 2),
          });
        } catch {
          // 向量/重排异常不影响结构化雷达主路径
        }
        const radar = catalog.getRelatedRadar(anchor, {
          limit: radarLimitVal,
          ...(semanticSeriesHits && semanticSeriesHits.length > 0 ? { semanticSeriesHits } : {}),
        });
        const sameSeriesMembers = anchor.series_id
          ? catalog.getSeriesMembers(anchor.series_id, anchor.lcsc_id, 24).map((m) => {
              const keySpecs = m.attrs
                .filter((a) =>
                  ['vout', 'iout', 'vin', 'resistance', 'capacitance', 'inductance', 'voltage_rating', 'tolerance', 'temp_coeff', 'frequency'].includes(
                    a.canonicalKey,
                  ),
                )
                .slice(0, 4)
                .map((a) => `${a.paramName}: ${a.valueText}`);
              return {
                lcsc_id: m.lcsc_id,
                mpn: m.model,
                brand: m.brand,
                package: m.package,
                library_type: m.library_type,
                stock: m.stock,
                ...(m.unit_price !== null ? { unit_price: m.unit_price } : {}),
                key_specs: keySpecs,
              };
            })
          : [];
        sendJson(200, {
          ok: true,
          found: true,
          anchor: {
            lcsc_id: anchor.lcsc_id,
            mpn: anchor.model,
            series_id: anchor.series_id,
            catalog_code: anchor.catalog_code,
            catalog_name: anchor.catalog_name,
            package: anchor.package,
          },
          same_series_members: sameSeriesMembers,
          related_radar: radar,
        });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/parts/datasheet-facts' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const memStore = getPartsMemoryService().getStore();
        const action = typeof body.action === 'string' ? body.action : 'record';
        const lcscId = typeof body.lcsc_id === 'string' ? body.lcsc_id.trim() : '';
        if (!lcscId) {
          sendJson(400, { ok: false, error: '缺少 lcsc_id' });
          return true;
        }
        if (action === 'list') {
          sendJson(200, { ok: true, lcsc_id: lcscId, facts: memStore.listDatasheetFacts(lcscId) });
          return true;
        }
        const paramName = typeof body.param_name === 'string' ? body.param_name.trim() : '';
        const valueText = typeof body.value_text === 'string' ? body.value_text.trim() : '';
        const pageRef = typeof body.page_ref === 'string' ? body.page_ref.trim() : '';
        const quote = typeof body.quote === 'string' ? body.quote.trim() : '';
        if (!paramName || !valueText || !pageRef) {
          sendJson(400, { ok: false, error: '缺少必填字段: param_name / value_text / page_ref' });
          return true;
        }
        const canonicalKey =
          typeof body.canonical_key === 'string' && body.canonical_key.trim()
            ? body.canonical_key.trim()
            : resolveCanonicalKey(paramName, paramName);
        const qty = parseQuantity(valueText, canonicalKey);
        const saved = memStore.recordDatasheetFact({
          lcsc_id: lcscId,
          canonical_key: canonicalKey,
          param_name: paramName,
          value_text: valueText,
          value_min: qty ? qty.min : null,
          value_max: qty ? qty.max : null,
          canonical_unit: qty ? qty.canonicalUnit : '',
          cond_text: typeof body.cond_text === 'string' ? body.cond_text : '',
          caveat: typeof body.caveat === 'string' ? body.caveat : '',
          page_ref: pageRef,
          quote,
        });
        sendJson(200, { ok: true, ...saved });
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if ((urlPath === '/api/web/search' || urlPath === '/api/search/web') && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const rawMode = typeof body.mode === 'string' ? body.mode.trim().toLowerCase() : undefined;
        const mode =
          rawMode === 'auto' || rawMode === 'module' || rawMode === 'datasheet'
            ? rawMode
            : undefined;
        const result = await unifiedWebSearch({
          query: typeof body.query === 'string' ? body.query : undefined,
          limit: typeof body.limit === 'number' ? body.limit : 5,
          fetch_urls: Array.isArray(body.fetch_urls) ? body.fetch_urls.map(String) : undefined,
          fetch_top: typeof body.fetch_top === 'number' ? body.fetch_top : 0,
          engines: Array.isArray(body.engines) ? body.engines.map(String) : undefined,
          max_content_chars:
            typeof body.max_content_chars === 'number' ? body.max_content_chars : undefined,
          mode,
          cwd,
          bypass_cooldown: body.bypass_cooldown === true,
        });
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/parts/datasheet' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await fetchDatasheet(
          cwd,
          {
            lcsc_id: typeof body.lcsc_id === 'string' ? body.lcsc_id : undefined,
            mpn: typeof body.mpn === 'string' ? body.mpn : undefined,
            pdf_url: typeof body.pdf_url === 'string' ? body.pdf_url : undefined,
            prefer_official: body.prefer_official === true,
          },
          undefined,
          bridge,
        );
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/parts/ocr' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await ocrDatasheetPages({
          cwd,
          lcsc_id: typeof body.lcsc_id === 'string' ? body.lcsc_id : undefined,
          local_path: typeof body.local_path === 'string' ? body.local_path : undefined,
          pages: Array.isArray(body.pages)
            ? (body.pages as number[])
            : typeof body.pages === 'string'
              ? body.pages
              : '',
          force_refresh: body.force_refresh === true,
          autoFetchPdf: async (lcscId) => {
            const dl = await fetchDatasheet(cwd, { lcsc_id: lcscId, prefer_official: true }, undefined, bridge);
            return dl.ok && dl.local_path ? dl.local_path : null;
          },
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/parts/ocr/test' && req.method === 'POST') {
      try {
        const result = await testOcrConnection();
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/vision/analyze' && req.method === 'POST') {
      try {
        const body = await readJsonBody();
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : options.workspaceDir;
        const result = await analyzeImageWithVision({
          cwd,
          image_path: typeof body.image_path === 'string' ? body.image_path : undefined,
          pdf_path: typeof body.pdf_path === 'string' ? body.pdf_path : undefined,
          lcsc_id: typeof body.lcsc_id === 'string' ? body.lcsc_id : undefined,
          pages: Array.isArray(body.pages)
            ? (body.pages as number[])
            : typeof body.pages === 'string'
              ? body.pages
              : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : '',
          autoFetchPdf: async (lcscId) => {
            const dl = await fetchDatasheet(cwd, { lcsc_id: lcscId, prefer_official: true }, undefined, bridge);
            return dl.ok && dl.local_path ? dl.local_path : null;
          },
        });
        sendJson(result.ok ? 200 : 400, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }

    if (urlPath === '/api/vision/test' && req.method === 'POST') {
      try {
        const result = await testVisionConnection();
        sendJson(200, result);
      } catch (err) {
        sendJson(500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return true;
    }
  return false;
}
