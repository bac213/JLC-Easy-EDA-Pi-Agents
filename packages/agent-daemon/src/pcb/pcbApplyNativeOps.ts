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
      const rawErrorCount =
        typeof raw.errorCount === 'number'
          ? raw.errorCount
          : typeof raw.errorsCount === 'number'
            ? raw.errorsCount
            : groups.reduce((acc, g) => {
                const sev = String(g.severity ?? g.level ?? 'error').toLowerCase();
                if (sev.includes('warn')) return acc;
                const items = Array.isArray(g.items) ? g.items.length : 1;
                return acc + items;
              }, 0);
      const rawWarnCount =
        typeof raw.warningCount === 'number'
          ? raw.warningCount
          : groups.reduce((acc, g) => {
              const sev = String(g.severity ?? g.level ?? '').toLowerCase();
              if (!sev.includes('warn')) return acc;
              const items = Array.isArray(g.items) ? g.items.length : 1;
              return acc + items;
            }, 0);
      const groupViolationCount = (g: Record<string, unknown>): number => {
        if (typeof g.count === 'number' && Number.isFinite(g.count)) return g.count;
        if (Array.isArray(g.items)) return g.items.length;
        if (Array.isArray(g.errors)) return g.errors.length;
        if (Array.isArray(g.violations)) return g.violations.length;
        return 0;
      };
      // Prioritize non-zero violation groups first so real DRC errors (Via-in-Pad, Acute Angle, etc.)
      // are NEVER truncated behind 12+ zero-count groups!
      const sortedGroups = [...groups].sort((a, b) => groupViolationCount(b) - groupViolationCount(a));
      const nonEmptyGroupCount = sortedGroups.filter((g) => groupViolationCount(g) > 0).length;
      const passed =
        typeof raw.passed === 'boolean'
          ? raw.passed && rawErrorCount === 0
          : String(raw.state ?? '').toLowerCase() !== 'failed' && rawErrorCount === 0;
      return {
        ok: true,
        action: 'detailed_drc',
        api: 'checkDetailed',
        passed,
        errorCount: rawErrorCount,
        warningCount: rawWarnCount,
        nonEmptyGroupCount,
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
    passed,
    errorCount,
    warningCount: 0,
    groups: Array.isArray(legacy) ? legacy.slice(0, 60) : [],
    raw: legacy,
  };
}

async function handleRatlines(eda: EDA, input: NativePcbOpInput) {
  await assertCanvas(eda);
  const pcbDoc = eda.pcb_Document as unknown as {
    getCalculatingRatlineStatus?: () => Promise<unknown>;
    startCalculatingRatline?: () => Promise<unknown>;
    getRatlines?: (opts?: { cursor?: string; limit?: number }) => Promise<unknown>;
  };
  requireState(typeof pcbDoc?.getRatlines === 'function', '当前 EDA 版本不支持 pcb_Document.getRatlines');

  try {
    const st = await pcbDoc.getCalculatingRatlineStatus?.();
    const statusText = typeof st === 'string' ? st.toLowerCase() : String((st as Record<string, unknown>)?.status ?? '').toLowerCase();
    if (!statusText || statusText === 'inactive' || statusText === 'idle' || statusText === 'false') {
      await pcbDoc.startCalculatingRatline?.();
      await sleepMs(200);
    }
  } catch {
    /* best effort */
  }

  const cap = Math.max(50, Math.min(2000, Math.round(input.maxRatlines ?? 500)));
  const items: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < 8; page++) {
    const res = await pcbDoc.getRatlines(cursor ? { cursor, limit: Math.min(500, cap - items.length) } : { limit: Math.min(500, cap) });
    if (Array.isArray(res)) {
      for (const r of res) {
        if (items.length >= cap) {
          truncated = true;
          break;
        }
        if (r && typeof r === 'object') items.push(r as Record<string, unknown>);
      }
      break;
    }
    if (res && typeof res === 'object') {
      const obj = res as Record<string, unknown>;
      const list = Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.ratlines)
          ? obj.ratlines
          : [];
      for (const r of list) {
        if (items.length >= cap) {
          truncated = true;
          break;
        }
        if (r && typeof r === 'object') items.push(r as Record<string, unknown>);
      }
      const next = typeof obj.nextCursor === 'string' && obj.nextCursor ? obj.nextCursor : undefined;
      if (!next || items.length >= cap) {
        if (next) truncated = true;
        break;
      }
      cursor = next;
    } else {
      break;
    }
  }

  const byNet: Record<string, number> = {};
  for (const r of items) {
    const net = String(r.net ?? r.netName ?? 'UNKNOWN');
    byNet[net] = (byNet[net] ?? 0) + 1;
  }

  return {
    ok: true,
    action: 'ratlines',
    unroutedCount: items.length,
    truncated,
    byNet,
    ratlines: items.slice(0, 120),
  };
}

async function handleScreenshot(eda: EDA, input: NativePcbOpInput) {
  await assertCanvas(eda);
  const docInfo = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  const baseTabId = (docInfo as unknown as { tabId?: string })?.tabId;
  const ctrl = eda.dmt_EditorControl as unknown as {
    zoomToAll?: (tabId?: string) => Promise<unknown>;
    zoomToRegion?: (l: number, r: number, t: number, b: number, tabId?: string) => Promise<unknown>;
    openPcb3DPreview?: (tabId?: string) => Promise<string | undefined>;
    waitForDocumentReady?: (tabId: string) => Promise<unknown>;
    getCurrentRenderedAreaImage?: (tabId?: string) => Promise<unknown>;
    closeDocument?: (tabId: string) => Promise<unknown>;
  };

  let targetTab = baseTabId;
  let opened3dTab: string | undefined;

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
      await ctrl.zoomToRegion(toMil(zr.minXMm), toMil(zr.maxXMm), toMil(zr.maxYMm), toMil(zr.minYMm), targetTab);
      await sleepMs(150);
    } else if (typeof ctrl?.zoomToAll === 'function') {
      await ctrl.zoomToAll(targetTab);
      await sleepMs(150);
    }

    requireState(typeof ctrl?.getCurrentRenderedAreaImage === 'function', '当前版本不支持 getCurrentRenderedAreaImage');
    const rawImg = await ctrl.getCurrentRenderedAreaImage(targetTab);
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
  let savedPath: string | null = null;
  if (input.outputDir && typeof sysFs?.saveFileToFileSystem === 'function') {
    const fileName = input.fileName?.trim() || (file as { name?: string })?.name || defaultName;
    const rawDir = input.outputDir;
    const dirUri =
      rawDir.endsWith('/') || rawDir.endsWith('\\')
        ? rawDir
        : `${rawDir}${rawDir.includes('\\') ? '\\' : '/'}`;
    const saved = await sysFs.saveFileToFileSystem(dirUri, file, fileName);
    requireState(saved === true, `导出文件落盘失败：${dirUri}${fileName}`);
    savedPath = `${rawDir.replace(/[\\/]+$/, '')}/${fileName}`;
  }

  return {
    ok: true,
    action: 'export',
    kind,
    fileName: (file as { name?: string })?.name ?? defaultName,
    size: typeof (file as { size?: number })?.size === 'number' ? (file as { size: number }).size : undefined,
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
