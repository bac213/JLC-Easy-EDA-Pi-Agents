/**
 * EasyEDA Pro v4.1 Desktop native operations bundle (`applyNativeOps.iife.js`),
 * absorbing battle-tested signatures verified in official `easyeda/eext-run-api-gateway`:
 * - `import_changes`: auto SCH -> PCB board creation + `importChanges(schUuid, true)` + readback poll
 * - `detailed_drc`: `pcb_Drc.checkDetailed({ includeGroups: true })` (clean fallback to `check`)
 * - `ratlines`: `startCalculatingRatline()` + paginated `getRatlines()`
 * - `screenshot`: real 2D (`getCurrentRenderedAreaImage`) / 3D (`openPcb3DPreview`) capture
 * - `export`: Gerber / BOM / Pick-and-Place / STEP / PDF / Netlist via `pcb_ManufactureData`
 * - `native_autoroute_ref`: optional reference hook to `pcb_Document.startAutoRouting` (disabled by default unless explicitly requested)
 */
import { assertCanvas, NM, requireState } from './scene.js';

export type NativePcbOpAction =
  | 'import_changes'
  | 'detailed_drc'
  | 'ratlines'
  | 'screenshot'
  | 'export';

export interface NativePcbOpInput {
  action: NativePcbOpAction;
  schematicUuid?: string;
  force?: boolean;
  includeGroups?: boolean;
  filterNet?: string;
  filterType?: string;
  maxViolations?: number;
  maxRatlines?: number;
  mode3d?: boolean;
  zoomRegionMm?: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number };
  exportKind?: 'gerber' | 'bom' | 'pick_place' | 'step' | 'pdf' | 'netlist';
  exportFormat?: string;
  outputDir?: string;
  fileName?: string;
}

const MM_TO_MIL = 1e6 / NM;
const toMil = (mm: number) => Math.round(mm * MM_TO_MIL * 1000) / 1000;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleImportChanges(eda: EDA, input: NativePcbOpInput) {
  const dmtBoard = eda.dmt_Board as unknown as {
    getAllBoardsInfo?: () => Promise<
      Array<{ schematic?: string | { uuid?: string }; pcb?: string | { uuid?: string }; name?: string }>
    >;
    createBoard?: (schUuid: string) => Promise<unknown>;
  };
  const dmtSch = eda.dmt_Schematic as unknown as {
    getAllSchematicsInfo?: () => Promise<Array<{ uuid?: string; name?: string }>>;
  };

  const extractUuid = (val: unknown): string => {
    if (typeof val === 'string') return val.trim();
    if (val && typeof val === 'object' && typeof (val as { uuid?: unknown }).uuid === 'string') {
      return ((val as { uuid: string }).uuid).trim();
    }
    return '';
  };

  let schematicUuid = input.schematicUuid?.trim() || '';
  if (!schematicUuid && typeof dmtBoard?.getAllBoardsInfo === 'function') {
    const boards = (await dmtBoard.getAllBoardsInfo().catch(() => [])) ?? [];
    for (const b of boards) {
      const u = extractUuid(b?.schematic);
      if (u) {
        schematicUuid = u;
        break;
      }
    }
  }
  if (!schematicUuid && typeof dmtSch?.getAllSchematicsInfo === 'function') {
    const schs = (await dmtSch.getAllSchematicsInfo().catch(() => [])) ?? [];
    schematicUuid = schs.find((s) => s?.uuid)?.uuid ?? '';
  }
  requireState(schematicUuid, '未能解析原理图 UUID，请先打开工程或传入 schematicUuid');

  const warnings: string[] = [];
  await assertCanvas(eda);

  const getRefs = async (): Promise<string[]> => {
    const comps = (await eda.pcb_PrimitiveComponent.getAll()) ?? [];
    return comps
      .map((c) => c.getState_Designator())
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  };

  const beforeRefs = await getRefs();
  const beforeKey = [...beforeRefs].sort().join(',');
  const force = input.force !== false;
  const pcbDoc = eda.pcb_Document as unknown as {
    importChanges?: (schUuid: string, force?: boolean) => Promise<unknown>;
  };
  requireState(typeof pcbDoc?.importChanges === 'function', '当前 EDA 版本不支持 pcb_Document.importChanges');

  const raw = await pcbDoc.importChanges(schematicUuid, force);
  if (!force) {
    return {
      ok: true,
      action: 'import_changes',
      applied: false,
      pendingConfirmation: true,
      raw,
      warnings,
    };
  }

  let afterRefs = await getRefs();
  for (let i = 0; i < 8 && (afterRefs.length === 0 || [...afterRefs].sort().join(',') === beforeKey); i++) {
    await sleepMs(300);
    afterRefs = await getRefs();
  }

  if (afterRefs.length === 0) {
    return {
      ok: false,
      action: 'import_changes',
      code: 'IMPORT_EMPTY',
      error:
        'pcb_Document.importChanges 回读后 PCB 仍无器件：请确认原理图已保存且已写入工程 Source 数据',
      warnings,
    };
  }

  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const r of afterRefs) {
    if (seen.has(r)) duplicates.push(r);
    seen.add(r);
  }
  if (duplicates.length > 0) {
    warnings.push(`检测到重复位号：${[...new Set(duplicates)].slice(0, 20).join(', ')}`);
  }

  return {
    ok: true,
    action: 'import_changes',
    applied: true,
    schematicUuid,
    beforeCount: beforeRefs.length,
    afterCount: afterRefs.length,
    designators: [...seen].sort().slice(0, 300),
    duplicateDesignators: [...new Set(duplicates)],
    warnings,
  };
}

async function handleDetailedDrc(eda: EDA, input: NativePcbOpInput) {
  await assertCanvas(eda);
  const drcApi = eda.pcb_Drc as unknown as {
    checkDetailed?: (opts: { includeGroups?: boolean }) => Promise<unknown>;
    check?: (strict?: boolean, userInterface?: boolean, includeVerboseError?: boolean) => Promise<unknown>;
  };

  if (typeof drcApi?.checkDetailed === 'function') {
    const raw = (await drcApi.checkDetailed({
      includeGroups: input.includeGroups !== false,
    })) as Record<string, unknown> | boolean | null;
    if (raw && typeof raw === 'object') {
      const groups = Array.isArray(raw.groups)
        ? (raw.groups as Array<Record<string, unknown>>)
        : Array.isArray(raw.errors)
          ? (raw.errors as Array<Record<string, unknown>>)
          : [];
      const count = (value: unknown) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
      const isWarning = (v: Record<string, unknown>) =>
        String(v.severity ?? v.level ?? '').toLowerCase().includes('warn');
      const groupViolationCount = (g: Record<string, unknown>): number =>
        count(g.count) ?? [g.items, g.errors, g.violations].find(Array.isArray)?.length ?? 1;

      // v4.1 group counts describe rule groups, not individual violations.
      const violations = Array.isArray(raw.violations) ? raw.violations as Record<string, unknown>[] : undefined;
      const byType = new Map<string, number>();
      for (const violation of violations ?? []) {
        const type = String(violation.errorType ?? violation.ruleName ?? 'UNKNOWN');
        byType.set(type, (byType.get(type) ?? 0) + 1);
      }
      const reportedTotal = count(raw.totalCount);
      const reportedErrors = count(raw.errorCount) ?? count(raw.errorsCount);
      const warningCount = count(raw.warningCount) ?? violations?.filter(isWarning).length ??
        groups.filter(isWarning).reduce((n, g) => n + groupViolationCount(g), 0);
      const legacyErrors = reportedErrors ?? groups.filter(g => !isWarning(g))
        .reduce((n, g) => n + groupViolationCount(g), 0);
      const totalCount = reportedTotal ?? violations?.length ?? (legacyErrors + warningCount);
      const errorCount = Math.max(0, totalCount - warningCount, reportedErrors ?? 0);
      const state = String(raw.state ?? '').toLowerCase();
      const failedItems = count(raw.failedItems) ?? 0;
      const hasResult = reportedTotal !== undefined || violations !== undefined || reportedErrors !== undefined ||
        Array.isArray(raw.errors) || Array.isArray(raw.groups) || typeof raw.passed === 'boolean';
      const complete = hasResult && failedItems === 0 && (!state || state === 'passed' || state === 'failed') &&
        (raw.failedItems === undefined || count(raw.failedItems) !== undefined) &&
        (raw.totalCount === undefined || reportedTotal !== undefined) &&
        totalCount >= (violations?.length ?? 0) && totalCount >= errorCount + warningCount;
      // Prioritize non-zero violation groups first so real DRC errors (Via-in-Pad, Acute Angle, etc.)
      // are NEVER truncated behind 12+ zero-count groups!
      const sortedGroups = [...groups].sort((a, b) => groupViolationCount(b) - groupViolationCount(a));
      const nonEmptyGroupCount = sortedGroups.filter((g) => groupViolationCount(g) > 0).length;

      // Apply optional post-summary filtering AFTER full-board totals / byType are computed.
      const filterNetNorm = typeof input.filterNet === 'string' ? input.filterNet.trim().toLowerCase() : '';
      const filterTypeNorm = typeof input.filterType === 'string' ? input.filterType.trim().toLowerCase() : '';
      const isFiltered = Boolean(filterNetNorm || filterTypeNorm);
      const rawMaxViolations =
        typeof input.maxViolations === 'number' && Number.isFinite(input.maxViolations)
          ? input.maxViolations
          : 40;
      const maxViolations = Math.max(1, Math.min(200, Math.floor(rawMaxViolations)));

      const matchesNet = (v: Record<string, unknown>): boolean => {
        if (!filterNetNorm) return true;
        const fields: string[] = [];
        for (const k of ['net', 'netName', 'message', 'description']) {
          if (v[k] !== undefined && v[k] !== null) fields.push(String(v[k]));
        }
        for (const k of ['objects', 'primitives']) {
          if (v[k] !== undefined && v[k] !== null) {
            try {
              fields.push(JSON.stringify(v[k]));
            } catch {
              /* ignore unserializable field */
            }
          }
        }
        return fields.some((f) => f.toLowerCase().includes(filterNetNorm));
      };
      const matchesType = (v: Record<string, unknown>): boolean => {
        if (!filterTypeNorm) return true;
        const fields = [v.errorType, v.ruleName]
          .filter((x) => x !== undefined && x !== null)
          .map((x) => String(x).toLowerCase());
        return fields.some((f) => f === filterTypeNorm || f.includes(filterTypeNorm));
      };

      const filteredViolations =
        violations && isFiltered
          ? violations.filter((v) => matchesNet(v) && matchesType(v))
          : violations;
      const violationsTruncated = isFiltered
        ? (violations ? violations.length < totalCount : false) ||
          (filteredViolations?.length ?? 0) > maxViolations
        : (violations ? violations.length < totalCount : false) || totalCount > maxViolations;

      return {
        ok: true,
        action: 'detailed_drc',
        api: 'checkDetailed',
        passed: complete && raw.passed !== false && state !== 'failed' && errorCount === 0,
        state: raw.state,
        complete,
        failedItems,
        totalCount,
        errorCount,
        warningCount,
        byType: Object.fromEntries(byType),
        ...(isFiltered ? { filteredCount: filteredViolations?.length ?? 0 } : {}),
        violations: filteredViolations?.slice(0, maxViolations),
        violationsTruncated,
        nonEmptyGroupCount,
        groupCountNote: 'groups[].count 为规则分组计数，实际违规总条数请以 totalCount / errorCount / byType 为准',
        groups: sortedGroups.slice(0, 60),
        rawSummary: typeof raw.summary === 'string' ? raw.summary : undefined,
      };
    }
  }

  requireState(typeof drcApi?.check === 'function', '当前 EDA 版本不支持 pcb_Drc.check');
  const legacy = await drcApi.check(false, false, true);
  const passed = Array.isArray(legacy) ? legacy.length === 0 : legacy === true;
  const errorCount = Array.isArray(legacy) ? legacy.length : passed ? 0 : 1;
  return {
    ok: true,
    action: 'detailed_drc',
    api: 'check',
    complete: true,
    totalCount: errorCount,
    passed,
    errorCount,
    warningCount: 0,
    groups: Array.isArray(legacy) ? legacy.slice(0, 60) : [],
    raw: legacy,
  };
}

async function handleRatlines(eda: EDA, input: NativePcbOpInput) {
  const target = await assertCanvas(eda);
  const pcbDoc = eda.pcb_Document as unknown as {
    getCalculatingRatlineStatus?: () => Promise<unknown>;
    startCalculatingRatline?: () => Promise<unknown>;
    getRatlines?: (opts?: { cursor?: string; limit?: number }) => Promise<unknown>;
  };
  requireState(typeof pcbDoc?.getRatlines === 'function', '当前 EDA 版本不支持 pcb_Document.getRatlines');

  const st = await pcbDoc.getCalculatingRatlineStatus?.();
  const stObj = typeof st === 'object' && st ? (st as Record<string, unknown>) : undefined;
  const rawStatus = stObj
    ? (stObj.status ?? stObj.calculating ?? stObj.active ?? '')
    : (st ?? '');
  const statusText = String(rawStatus).toLowerCase();
  if (statusText === 'inactive' || statusText === 'idle' || statusText === 'false' ||
      (!statusText && pcbDoc.startCalculatingRatline)) {
    requireState(pcbDoc.startCalculatingRatline && await pcbDoc.startCalculatingRatline() !== false,
      '飞线计算未启用，无法确认全板连通性');
    await sleepMs(200);
  }

  // Bound only the detail payload. Even maxRatlines=0 must query all nets.
  const cap = Math.max(0, Math.min(120, Math.floor(input.maxRatlines ?? 120)));
  const ratlines: Array<Record<string, unknown>> = [];
  const byNet = new Map<string, number>();
  const zeroLengthByNet = new Map<string, number>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let expected: number | undefined;
  let unroutedCount = 0;
  let zeroLengthCount = 0;
  for (;;) {
    const res = await pcbDoc.getRatlines(cursor ? { cursor, limit: 500 } : { limit: 500 });
    requireState(res && typeof res === 'object', '飞线读取无有效回执，无法确认全板连通性');
    const page = res as Record<string, unknown>;
    const list = Array.isArray(res) ? res : page.items ?? page.ratlines;
    requireState(Array.isArray(list), '飞线分页缺少明细，无法确认全板连通性');
    if (typeof page.total === 'number') {
      requireState(expected === undefined || expected === page.total, '读取中飞线总数变化，请重新核验');
      expected = page.total;
    }
    for (const item of list) {
      requireState(item && typeof item === 'object', '飞线明细无效，请重新核验');
      const net = String(item.net ?? item.netName ?? 'UNKNOWN');
      byNet.set(net, (byNet.get(net) ?? 0) + 1);
      unroutedCount++;
      // Coincident endpoints (within 0.001 mil float jitter) can still be disconnected across layers.
      const isZeroLen =
        (typeof item.length === 'number' && Number.isFinite(item.length) && item.length <= 1e-3) ||
        (Number.isFinite(item.start?.x) && Number.isFinite(item.start?.y) &&
          Number.isFinite(item.end?.x) && Number.isFinite(item.end?.y) &&
          Math.hypot(item.start.x - item.end.x, item.start.y - item.end.y) <= 1e-3);
      if (isZeroLen) {
        zeroLengthCount++;
        zeroLengthByNet.set(net, (zeroLengthByNet.get(net) ?? 0) + 1);
      }
      if (ratlines.length < cap) ratlines.push(item);
    }
    const next = typeof page.nextCursor === 'string' ? page.nextCursor : '';
    if (page.hasMore === false || (!next && page.hasMore !== true)) break;
    requireState(next && !cursors.has(next) && list.length > 0, '飞线分页未完成或游标重复，请重新核验');
    cursors.add(next);
    cursor = next;
  }
  await assertCanvas(eda, target);
  requireState(expected === undefined || expected === unroutedCount, '飞线分页数量不完整，请重新核验');
  return {
    ok: true,
    action: 'ratlines',
    complete: true,
    unroutedCount,
    truncated: unroutedCount > ratlines.length,
    byNet: Object.fromEntries(byNet),
    zeroLengthCount,
    zeroLengthByNet: Object.fromEntries(zeroLengthByNet),
    ...(zeroLengthCount > 0
      ? {
          zeroLengthHint:
            "检出零长度飞线（多为换层过孔未与走线连通）：EasyEDA Pro v4.1 须先建过孔再建走线，且走线端点坐标需与过孔中心 mil 3 位小数一致；优先使用 eda_pcb_patch(action='apply') 投放过孔与走线",
        }
      : {}),
    ratlines,
  };
}

async function handleScreenshot(eda: EDA, input: NativePcbOpInput) {
  await assertCanvas(eda);
  const docInfo = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const baseTabId = (docInfo as unknown as { tabId?: string })?.tabId;
  const ctrl = eda.dmt_EditorControl as unknown as {
    zoomToAll?: (tabId?: string) => Promise<unknown>;
    zoomToAllPrimitives?: (tabId?: string) => Promise<unknown>;
    zoomToRegion?: (l: number, r: number, t: number, b: number, tabId?: string) => Promise<unknown>;
    openPcb3DPreview?: (tabId?: string) => Promise<string | undefined>;
    waitForDocumentReady?: (tabId: string) => Promise<unknown>;
    getCurrentRenderedAreaImage?: (tabId?: string) => Promise<unknown>;
    closeDocument?: (tabId: string) => Promise<unknown>;
  };

  let targetTab = baseTabId;
  let opened3dTab: string | undefined;
  let zoomApplied = false;

  try {
    if (input.mode3d === true) {
      requireState(typeof ctrl?.openPcb3DPreview === 'function', '当前版本不支持 3D 预览截图');
      opened3dTab = await ctrl.openPcb3DPreview(baseTabId);
      if (opened3dTab) {
        targetTab = opened3dTab;
        await ctrl.waitForDocumentReady?.(opened3dTab);
        await sleepMs(300);
      }
    } else if (input.zoomRegionMm && typeof ctrl?.zoomToRegion === 'function') {
      const zr = input.zoomRegionMm;
      const left = toMil(Math.min(zr.minXMm, zr.maxXMm));
      const right = toMil(Math.max(zr.minXMm, zr.maxXMm));
      const top = toMil(Math.max(zr.minYMm, zr.maxYMm));
      const bottom = toMil(Math.min(zr.minYMm, zr.maxYMm));
      const attempts: Array<() => Promise<unknown>> = [
        () => ctrl.zoomToRegion!(left, right, top, bottom, targetTab),
        ...(targetTab ? [() => ctrl.zoomToRegion!(left, right, top, bottom)] : []),
        () => ctrl.zoomToRegion!(left, right, bottom, top, targetTab),
        ...(targetTab ? [() => ctrl.zoomToRegion!(left, right, bottom, top)] : []),
      ];
      for (const tryZoom of attempts) {
        try {
          const zRes = await tryZoom();
          if (zRes !== false) {
            zoomApplied = true;
            break;
          }
        } catch {
          /* retry next signature / active tab */
        }
      }
      await sleepMs(350);
    } else if (typeof ctrl?.zoomToAllPrimitives === 'function') {
      await ctrl.zoomToAllPrimitives(targetTab).catch(() => undefined);
      await sleepMs(200);
    } else if (typeof ctrl?.zoomToAll === 'function') {
      await ctrl.zoomToAll(targetTab).catch(() => undefined);
      await sleepMs(200);
    }

    requireState(typeof ctrl?.getCurrentRenderedAreaImage === 'function', '当前版本不支持 getCurrentRenderedAreaImage');
    let rawImg = await ctrl.getCurrentRenderedAreaImage(targetTab);
    if (!rawImg && targetTab) {
      rawImg = await ctrl.getCurrentRenderedAreaImage();
    }
    let dataUrl = '';
    if (typeof rawImg === 'string') {
      dataUrl = rawImg;
    } else if (rawImg && typeof rawImg === 'object' && typeof (rawImg as Blob).arrayBuffer === 'function') {
      const buf = new Uint8Array(await (rawImg as Blob).arrayBuffer());
      const chunks: string[] = [];
      for (let i = 0; i < buf.length; i += 0x8000) {
        chunks.push(String.fromCharCode(...buf.subarray(i, Math.min(i + 0x8000, buf.length))));
      }
      const b64 = typeof btoa === 'function' ? btoa(chunks.join('')) : '';
      dataUrl = b64 ? `data:image/png;base64,${b64}` : '';
    }
    return {
      ok: true,
      action: 'screenshot',
      mode: input.mode3d === true ? '3d' : '2d',
      zoomApplied,
      ...(input.zoomRegionMm ? { zoomRegionMm: input.zoomRegionMm } : {}),
      hasImage: dataUrl.length > 0,
      imageBytesApprox: Math.round((dataUrl.length * 3) / 4),
      dataUrl,
    };
  } finally {
    if (opened3dTab && typeof ctrl?.closeDocument === 'function') {
      try {
        await ctrl.closeDocument(opened3dTab);
      } catch {
        /* ignore close errors */
      }
    }
  }
}

async function handleExport(eda: EDA, input: NativePcbOpInput) {
  await assertCanvas(eda);
  const kind = input.exportKind ?? 'gerber';
  const mfg = eda.pcb_ManufactureData as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  requireState(mfg, '当前版本不支持 pcb_ManufactureData');

  let file: unknown;
  let defaultName = `${kind}.zip`;
  if (kind === 'gerber') {
    file = await mfg.getGerberFile?.();
    defaultName = 'gerber.zip';
  } else if (kind === 'bom') {
    const fmt = input.exportFormat === 'xlsx' ? 'xlsx' : 'csv';
    file = await mfg.getBomFile?.(undefined, fmt);
    defaultName = `bom.${fmt}`;
  } else if (kind === 'pick_place') {
    const fmt = input.exportFormat === 'xlsx' ? 'xlsx' : 'csv';
    file = await mfg.getPickAndPlaceFile?.(undefined, fmt, 'mm');
    defaultName = `cpl.${fmt}`;
  } else if (kind === 'step') {
    file = await mfg.get3DFile?.();
    defaultName = 'board.step';
  } else if (kind === 'pdf') {
    file = await mfg.getPdfFile?.();
    defaultName = 'board.pdf';
  } else if (kind === 'netlist') {
    const fmt = input.exportFormat?.trim() || 'Protel2';
    file = await mfg.getNetlistFile?.(input.fileName ?? 'netlist', fmt);
    defaultName = `netlist.net`;
  }
  requireState(file, `导出 ${kind} 未返回文件对象`);

  const sysFs = eda.sys_FileSystem as unknown as {
    saveFileToFileSystem?: (dir: string, f: unknown, name: string) => Promise<unknown>;
  };
  const resolvedFileName = input.fileName?.trim() || (file as { name?: string })?.name || defaultName;
  const reportedSize =
    typeof (file as { size?: number })?.size === 'number' ? (file as { size: number }).size : undefined;
  let savedPath: string | null = null;

  if (input.outputDir) {
    let saved = false;
    if (typeof sysFs?.saveFileToFileSystem === 'function') {
      const rawDir = input.outputDir;
      const dirUri =
        rawDir.endsWith('/') || rawDir.endsWith('\\')
          ? rawDir
          : `${rawDir}${rawDir.includes('\\') ? '\\' : '/'}`;
      try {
        saved = (await sysFs.saveFileToFileSystem(dirUri, file, resolvedFileName)) === true;
      } catch {
        saved = false;
      }
      if (saved) {
        savedPath = `${rawDir.replace(/[\\/]+$/, '')}/${resolvedFileName}`;
      }
    }

    if (!saved) {
      const MAX_HOST_SAVE_BYTES = 25 * 1024 * 1024;
      let buf: Uint8Array | null = null;
      if (file && typeof file === 'object' && typeof (file as Blob).arrayBuffer === 'function') {
        buf = new Uint8Array(await (file as Blob).arrayBuffer());
      } else if (file instanceof Uint8Array) {
        buf = file;
      } else if (file instanceof ArrayBuffer) {
        buf = new Uint8Array(file);
      } else if (typeof file === 'string') {
        buf = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(file) : null;
      }
      requireState(buf !== null, `导出文件落盘失败且无法提取二进制内容：${resolvedFileName}`);
      requireState(
        buf.length <= MAX_HOST_SAVE_BYTES,
        `导出文件超过 25 MB 宿主回传上限（${buf.length} 字节），且 saveFileToFileSystem 未成功落盘`,
      );
      const chunks: string[] = [];
      for (let i = 0; i < buf.length; i += 0x8000) {
        chunks.push(String.fromCharCode(...buf.subarray(i, Math.min(i + 0x8000, buf.length))));
      }
      const fileBase64 =
        typeof btoa === 'function'
          ? btoa(chunks.join(''))
          : typeof Buffer !== 'undefined'
            ? Buffer.from(buf).toString('base64')
            : '';
      requireState(fileBase64.length > 0 || buf.length === 0, `导出文件 Base64 编码失败：${resolvedFileName}`);
      return {
        ok: true,
        action: 'export',
        kind,
        fileName: resolvedFileName,
        size: reportedSize ?? buf.length,
        savedPath: null,
        needsHostSave: true,
        fileBase64,
      };
    }
  }

  return {
    ok: true,
    action: 'export',
    kind,
    fileName: resolvedFileName,
    size: reportedSize,
    savedPath,
  };
}

export async function applyNativeOps(eda: EDA, input: NativePcbOpInput) {
  requireState(input && typeof input.action === 'string', '缺少原生操作 action');
  switch (input.action) {
    case 'import_changes':
      return handleImportChanges(eda, input);
    case 'detailed_drc':
      return handleDetailedDrc(eda, input);
    case 'ratlines':
      return handleRatlines(eda, input);
    case 'screenshot':
      return handleScreenshot(eda, input);
    case 'export':
      return handleExport(eda, input);
    default:
      throw new Error(`不支持的原生操作 action: ${String((input as { action?: unknown }).action)}`);
  }
}
